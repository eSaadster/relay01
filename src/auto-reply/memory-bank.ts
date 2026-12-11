// Memory bank: a Hindsight-style memory layer for the host-side store.
//
// Enabled with USE_MEMORY_BANK=true. memory-store.ts keeps its public API and
// dispatches here, so callers (pi-agent, durable, harvester, tools) don't change.
//
// One SQLite file (~/relay01/memory/memory.sqlite) holds every bank. A bank is
// a memory scope: "global" or "user:<slackId>". Banks never read each other.
//
//   inbox         raw proposals (harvest, memory_write), not yet retained
//   facts         retained facts: kind world|experience, entities, time
//   observations  consolidated beliefs, each with evidence quotes and a
//                 proof count; refined in place, retired instead of deleted
//
// The three operations:
//   retain       inbox -> facts. An LLM rewrites each proposal as standalone
//                facts, tags kind/entities/time, and reuses known entity names.
//   recall       keyword (FTS5 bm25), semantic (optional embeddings),
//                graph (shared entities, one hop) and temporal (date range),
//                merged with reciprocal rank fusion.
//   reflect      recall, then an LLM reasons over the result with citations.
//
// Consolidation folds new facts into observations, then renders MEMORY.md
// from the strongest observations. MEMORY.md stays the injected "mental
// model" and stays hand-editable: edits are synced back before each pass
// (new bullets become manual observations, deleted bullets are retired).

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { logVerbose } from "../globals.js";
import { embedLocal, LOCAL_EMBEDDER_ID } from "./memory-embed.js";

export type Llm = (prompt: string) => Promise<string>;
export type FactKind = "world" | "experience";

export interface InboxItem {
  id: string;
  text: string;
  source: string;
  timestamp: string;
}

export interface RecallOptions {
  limit?: number;
  /** ISO date/time; restricts facts to this range (inclusive). */
  from?: string;
  to?: string;
}

export interface RecallHit {
  type: "observation" | "fact";
  id: string;
  bank: string;
  text: string;
  kind?: FactKind;
  proofCount?: number;
  when?: string;
  score: number;
}

export interface Evidence {
  fact: string;
  quote: string;
}

// ============================================================================
// Storage
// ============================================================================

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY, bank TEXT NOT NULL, text TEXT NOT NULL,
  source TEXT NOT NULL, timestamp TEXT NOT NULL,
  retained INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS inbox_bank ON inbox (bank, retained);
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY, bank TEXT NOT NULL, kind TEXT NOT NULL,
  text TEXT NOT NULL, entities TEXT NOT NULL DEFAULT '[]',
  occurred_at TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL,
  consolidated INTEGER NOT NULL DEFAULT 0, embedding BLOB
);
CREATE INDEX IF NOT EXISTS facts_bank ON facts (bank, consolidated);
CREATE TABLE IF NOT EXISTS fact_entities (
  bank TEXT NOT NULL, entity TEXT NOT NULL, fact_id TEXT NOT NULL,
  PRIMARY KEY (bank, entity, fact_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5 (
  text, entities, fact_id UNINDEXED, bank UNINDEXED,
  tokenize = 'porter unicode61'
);
CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY, bank TEXT NOT NULL, text TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]', proof_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, embedding BLOB
);
CREATE INDEX IF NOT EXISTS observations_bank ON observations (bank, status);
CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5 (
  text, obs_id UNINDEXED, bank UNINDEXED, tokenize = 'porter unicode61'
);
`;

const dbs = new Map<string, DatabaseSync>();

export function memoryBankEnabled(): boolean {
  return process.env.USE_MEMORY_BANK === "true";
}

function baseDir(): string {
  return path.join(os.homedir(), "relay01", "memory");
}

function db(): DatabaseSync {
  const file = path.join(baseDir(), "memory.sqlite");
  let handle = dbs.get(file);
  if (!handle) {
    mkdirSync(path.dirname(file), { recursive: true });
    handle = new DatabaseSync(file);
    handle.exec(SCHEMA);
    dbs.set(file, handle);
  }
  return handle;
}

/** Close every open bank database (tests, shutdown). */
export function closeMemoryBank(): void {
  for (const handle of dbs.values()) handle.close();
  dbs.clear();
}

function tx<T>(fn: () => T): T {
  const d = db();
  d.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    d.exec("COMMIT");
    return out;
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

function getMeta(key: string): string | undefined {
  const row = db().prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

function setMeta(key: string, value: string): void {
  db()
    .prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}

const sha = (s: string) =>
  createHash("sha1").update(s).digest("hex").slice(0, 12);
const now = () => new Date().toISOString();

// Serialize LLM passes per bank; SQLite itself is synchronous.
const locks = new Map<string, Promise<unknown>>();
function withBankLock<T>(bank: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(bank) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(
    bank,
    run.catch(() => {}),
  );
  return run;
}

// ============================================================================
// Embeddings (optional)
//   MEMORY_EMBEDDINGS=local   OmniDeBERTa on this machine (memory-embed.ts)
//   MEMORY_EMBEDDINGS=gemini  Google's API with GEMINI_API_KEY
// Stored vectors are tagged with the embedder that made them; switching
// embedders clears them and they are rebuilt on the next consolidation.
// ============================================================================

const EMBED_MODEL = "gemini-embedding-001";
const EMBED_DIM = 768;

type EmbedTask = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";
export type Embedder = (
  texts: string[],
  task: EmbedTask,
) => Promise<Float32Array[] | null>;

let embedderOverride: Embedder | undefined;
/** Tests inject a fake embedder; pass undefined to restore the default. */
export function setEmbedder(fn: Embedder | undefined): void {
  embedderOverride = fn;
}

/** Which embedder is configured, or null when semantic recall is off. */
export function embedderId(): string | null {
  if (embedderOverride) return "test";
  const mode = process.env.MEMORY_EMBEDDINGS;
  if (mode === "local") return LOCAL_EMBEDDER_ID;
  if (mode === "gemini" && process.env.GEMINI_API_KEY)
    return `gemini:${EMBED_MODEL}:${EMBED_DIM}`;
  return null;
}

/**
 * Vectors from different models share no space, even at equal width.
 * When the configured embedder changes, drop every stored vector.
 */
function syncEmbedder(): string | null {
  const id = embedderId();
  if (!id) return null;
  const stored = getMeta("embedder");
  if (stored === id) return id;
  tx(() => {
    if (stored) {
      db().exec("UPDATE facts SET embedding = NULL");
      db().exec("UPDATE observations SET embedding = NULL");
      console.warn(
        `[memory-bank] Embedder changed from ${stored} to ${id}; stored vectors cleared and will be rebuilt`,
      );
    }
    setMeta("embedder", id);
  });
  return id;
}

// OmniDeBERTa scores unrelated text around 0.55-0.63 and related text from
// about 0.68, so its floor sits between; Gemini scores lower overall. Within
// the floor, keep only what is close to the best match.
const SEMANTIC_FLOOR: Record<string, number> = { [LOCAL_EMBEDDER_ID]: 0.65 };
const SEMANTIC_BAND = 0.1;

/** Embed rows that have no vector yet, a batch per call. */
export async function backfillEmbeddings(
  bank: string,
  max = 200,
): Promise<number> {
  if (!syncEmbedder()) return 0;
  let done = 0;
  for (const table of ["facts", "observations"] as const) {
    const where = table === "observations" ? " AND status = 'active'" : "";
    const rows = db()
      .prepare(
        `SELECT id, text FROM ${table} WHERE bank = ? AND embedding IS NULL${where} LIMIT ?`,
      )
      .all(bank, max - done) as Array<{ id: string; text: string }>;
    done += await embedRows(table, rows);
    if (done >= max) break;
  }
  if (done) logVerbose(`[memory-bank] Embedded ${done} row(s) for ${bank}`);
  return done;
}

async function embed(
  texts: string[],
  task: EmbedTask,
): Promise<Float32Array[] | null> {
  if (texts.length === 0) return [];
  if (embedderOverride) return embedderOverride(texts, task);
  if (process.env.MEMORY_EMBEDDINGS === "local")
    return embedLocal(texts, task === "RETRIEVAL_QUERY" ? "query" : "document");
  const key = process.env.GEMINI_API_KEY;
  if (process.env.MEMORY_EMBEDDINGS !== "gemini" || !key) return null;
  try {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 100) {
      const batch = texts.slice(i, i + 100);
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${EMBED_MODEL}:batchEmbedContents`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": key,
          },
          body: JSON.stringify({
            requests: batch.map((text) => ({
              model: `models/${EMBED_MODEL}`,
              content: { parts: [{ text }] },
              taskType: task,
              outputDimensionality: EMBED_DIM,
            })),
          }),
          signal: AbortSignal.timeout(20_000),
        },
      );
      if (!res.ok)
        throw new Error(
          `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
        );
      const json = (await res.json()) as {
        embeddings: Array<{ values: number[] }>;
      };
      for (const e of json.embeddings)
        out.push(normalize(Float32Array.from(e.values)));
    }
    return out;
  } catch (err) {
    console.warn(
      `[memory-bank] WARNING: Embedding failed, semantic recall skipped: ${err}`,
    );
    return null;
  }
}

function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

const toBlob = (v: Float32Array) =>
  new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Uint8Array) =>
  new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

async function embedRows(
  table: "facts" | "observations",
  rows: Array<{ id: string; text: string }>,
): Promise<number> {
  if (rows.length === 0 || !syncEmbedder()) return 0;
  const vectors = await embed(
    rows.map((r) => r.text),
    "RETRIEVAL_DOCUMENT",
  );
  if (!vectors) return 0;
  const stmt = db().prepare(`UPDATE ${table} SET embedding = ? WHERE id = ?`);
  let n = 0;
  rows.forEach((r, i) => {
    if (vectors[i]) {
      stmt.run(toBlob(vectors[i]), r.id);
      n++;
    }
  });
  return n;
}

// ============================================================================
// Inbox
// ============================================================================

/** Queue raw proposals. Ids already seen (pending or retained) are skipped. */
export function bankPropose(bank: string, items: InboxItem[]): number {
  const stmt = db().prepare(
    "INSERT OR IGNORE INTO inbox (id, bank, text, source, timestamp) VALUES (?, ?, ?, ?, ?)",
  );
  let added = 0;
  tx(() => {
    for (const item of items) {
      if (!item.text.trim()) continue;
      added += Number(
        stmt.run(item.id, bank, item.text.trim(), item.source, item.timestamp)
          .changes,
      );
    }
  });
  logVerbose(`[memory-bank] Queued ${added} proposal(s) for ${bank}`);
  return added;
}

/** Proposals not yet retained plus facts not yet consolidated. */
export function bankPendingCount(bank: string): number {
  const d = db();
  const inbox = d
    .prepare("SELECT COUNT(*) AS n FROM inbox WHERE bank = ? AND retained = 0")
    .get(bank) as { n: number };
  const facts = d
    .prepare(
      "SELECT COUNT(*) AS n FROM facts WHERE bank = ? AND consolidated = 0",
    )
    .get(bank) as { n: number };
  return Number(inbox.n) + Number(facts.n);
}

// ============================================================================
// Retain: inbox -> facts
// ============================================================================

interface ExtractedFact {
  source: number;
  text: string;
  kind: FactKind;
  entities: string[];
  occurred_at: string | null;
}

function knownEntities(bank: string, limit = 80): string[] {
  const rows = db()
    .prepare(
      "SELECT entity, COUNT(*) AS n FROM fact_entities WHERE bank = ? GROUP BY entity ORDER BY n DESC LIMIT ?",
    )
    .all(bank, limit) as Array<{ entity: string }>;
  return rows.map((r) => r.entity);
}

function buildRetainPrompt(items: InboxItem[], entities: string[]): string {
  const lines = items
    .map((it, i) => `${i}. [${it.source} @ ${it.timestamp}] ${it.text}`)
    .join("\n");
  return `You turn notes from a Slack assistant's conversations into memory facts.

## Notes
${lines}

## Known entities (reuse these exact names when a note refers to the same thing)
${entities.length ? entities.join(", ") : "(none yet)"}

## Task
For each note, output zero or more facts as a JSON array of objects:
{"source": <note number>, "text": "<one self-contained sentence>", "kind": "world" | "experience", "entities": ["<name>", ...], "occurred_at": "<ISO date>" | null}

## Rules
- text must stand alone: replace pronouns and "today"/"yesterday" with names and dates (use the note's timestamp).
- kind "world": facts about people, the team, projects, systems, dates, decisions.
- kind "experience": what the assistant itself did, tried, or learned from doing it (e.g. "The assistant's deploy of X failed because Y").
- entities: people, teams, projects, products, systems named in the fact. Canonical names, no duplicates.
- occurred_at: when the fact happened or applies, if the note says; otherwise null.
- Split a note holding several facts. Drop notes that hold nothing durable.
- Output ONLY the JSON array.`;
}

export function parseJsonArray(response: string): unknown[] | null {
  const start = response.indexOf("[");
  const end = response.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(response.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function cleanEntities(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string") continue;
    const name = v.trim().replace(/\s+/g, " ").slice(0, 80);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out.slice(0, 12);
}

function cleanDate(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Without an LLM answer, keep each note as one world fact. */
function fallbackExtract(items: InboxItem[]): ExtractedFact[] {
  return items.map((it, i) => ({
    source: i,
    text: it.text,
    kind: "world",
    entities: [...new Set(it.text.match(/@[\w.-]+|#[\w-]+/g) ?? [])],
    occurred_at: null,
  }));
}

function parseExtracted(
  response: string,
  count: number,
): ExtractedFact[] | null {
  const arr = parseJsonArray(response);
  if (!arr) return null;
  const out: ExtractedFact[] = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const source = Number(r.source);
    const text = typeof r.text === "string" ? r.text.trim() : "";
    if (!Number.isInteger(source) || source < 0 || source >= count || !text)
      continue;
    out.push({
      source,
      text: text.slice(0, 500),
      kind: r.kind === "experience" ? "experience" : "world",
      entities: cleanEntities(r.entities),
      occurred_at: cleanDate(r.occurred_at),
    });
  }
  return out;
}

function insertFact(
  bank: string,
  id: string,
  f: Omit<ExtractedFact, "source">,
  source: string,
  createdAt: string,
  consolidated = 0,
): boolean {
  const d = db();
  const res = d
    .prepare(
      `INSERT OR IGNORE INTO facts (id, bank, kind, text, entities, occurred_at, source, created_at, consolidated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      bank,
      f.kind,
      f.text,
      JSON.stringify(f.entities),
      f.occurred_at,
      source,
      createdAt,
      consolidated,
    );
  if (!res.changes) return false;
  d.prepare(
    "INSERT INTO facts_fts (text, entities, fact_id, bank) VALUES (?, ?, ?, ?)",
  ).run(f.text, f.entities.join(" "), id, bank);
  const link = d.prepare(
    "INSERT OR IGNORE INTO fact_entities (bank, entity, fact_id) VALUES (?, ?, ?)",
  );
  for (const e of f.entities) link.run(bank, e, id);
  return true;
}

/** Retain every pending inbox item of a bank. Returns facts created. */
export async function bankRetain(bank: string, llm: Llm): Promise<number> {
  const items = db()
    .prepare(
      "SELECT id, text, source, timestamp FROM inbox WHERE bank = ? AND retained = 0 ORDER BY timestamp LIMIT 40",
    )
    .all(bank) as unknown as InboxItem[];
  if (items.length === 0) return 0;

  let extracted: ExtractedFact[] | null = null;
  try {
    extracted = parseExtracted(
      await llm(buildRetainPrompt(items, knownEntities(bank))),
      items.length,
    );
  } catch (err) {
    console.warn(
      `[memory-bank] WARNING: Retain LLM call failed for ${bank}: ${err}`,
    );
    throw err;
  }
  if (!extracted) {
    console.warn(
      `[memory-bank] WARNING: Retain output for ${bank} was not JSON; keeping notes as-is`,
    );
    extracted = fallbackExtract(items);
  }

  const created: Array<{ id: string; text: string }> = [];
  tx(() => {
    const perSource = new Map<number, number>();
    for (const f of extracted) {
      const n = perSource.get(f.source) ?? 0;
      perSource.set(f.source, n + 1);
      const item = items[f.source];
      const id = `${item.id}#${n}`;
      if (insertFact(bank, id, f, item.source, item.timestamp))
        created.push({ id, text: f.text });
    }
    const done = db().prepare("UPDATE inbox SET retained = 1 WHERE id = ?");
    for (const it of items) done.run(it.id);
  });
  await embedRows("facts", created);
  logVerbose(
    `[memory-bank] Retained ${items.length} note(s) into ${created.length} fact(s) for ${bank}`,
  );
  return created.length;
}

// ============================================================================
// Recall
// ============================================================================

const RRF_K = 60;

// Question words and fillers match nearly every fact; leave them out of OR queries.
const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has have how i if in " +
    "is it its me my of on or our should so that the their them there these they this to us was " +
    "we were what when where which who whom why will with would you your about any get got"
  ).split(" "),
);

export function ftsQuery(query: string): string | null {
  const terms = [
    ...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []),
  ].filter((t) => !STOPWORDS.has(t));
  return terms.length ? terms.map((t) => `"${t}"`).join(" OR ") : null;
}

function inRange(when: string | null, opts: RecallOptions): boolean {
  if (!opts.from && !opts.to) return true;
  if (!when) return false;
  const t = Date.parse(when);
  if (opts.from && t < Date.parse(opts.from)) return false;
  if (opts.to) {
    // A bare date "to" includes that whole day.
    const end = /^\d{4}-\d{2}-\d{2}$/.test(opts.to)
      ? Date.parse(opts.to) + 86_399_999
      : Date.parse(opts.to);
    if (t > end) return false;
  }
  return true;
}

interface FactRow {
  id: string;
  bank: string;
  kind: FactKind;
  text: string;
  entities: string;
  occurred_at: string | null;
  created_at: string;
  embedding: Uint8Array | null;
}

interface ObsRow {
  id: string;
  bank: string;
  text: string;
  evidence: string;
  proof_count: number;
  updated_at: string;
  embedding: Uint8Array | null;
}

/**
 * Recall from one or more banks with four strategies merged by reciprocal
 * rank fusion. An empty query lists the strongest observations, then the
 * newest facts.
 */
export async function bankRecall(
  banks: string[],
  query: string,
  opts: RecallOptions = {},
): Promise<RecallHit[]> {
  const limit = opts.limit ?? 20;
  if (banks.length === 0) return [];
  const d = db();
  const ph = banks.map(() => "?").join(",");
  const facts = d
    .prepare(
      `SELECT id, bank, kind, text, entities, occurred_at, created_at, embedding FROM facts WHERE bank IN (${ph})`,
    )
    .all(...banks) as unknown as FactRow[];
  const observations = d
    .prepare(
      `SELECT id, bank, text, evidence, proof_count, updated_at, embedding FROM observations WHERE bank IN (${ph}) AND status = 'active'`,
    )
    .all(...banks) as unknown as ObsRow[];

  const factById = new Map(facts.map((f) => [f.id, f]));
  const obsById = new Map(observations.map((o) => [o.id, o]));
  const timed = !!(opts.from || opts.to);
  const factOk = (f: FactRow) => inRange(f.occurred_at ?? f.created_at, opts);
  // In a time-bounded recall, an observation counts only if some evidence falls in range.
  const obsOk = (o: ObsRow) =>
    !timed ||
    (JSON.parse(o.evidence) as Evidence[]).some((e) => {
      const f = factById.get(e.fact);
      return f ? factOk(f) : false;
    });

  const toHit = (key: string, score: number): RecallHit | null => {
    const [type, id] = [key.slice(0, 1), key.slice(2)];
    if (type === "o") {
      const o = obsById.get(id);
      return o
        ? {
            type: "observation",
            id,
            bank: o.bank,
            text: o.text,
            proofCount: o.proof_count,
            when: o.updated_at,
            score,
          }
        : null;
    }
    const f = factById.get(id);
    return f
      ? {
          type: "fact",
          id,
          bank: f.bank,
          text: f.text,
          kind: f.kind,
          when: f.occurred_at ?? f.created_at,
          score,
        }
      : null;
  };

  if (!query.trim()) {
    const shown = new Set(observations.filter(obsOk).map((o) => o.text));
    const ranked = [
      ...observations
        .filter(obsOk)
        .sort(
          (a, b) =>
            b.proof_count - a.proof_count ||
            b.updated_at.localeCompare(a.updated_at),
        )
        .map((o) => `o:${o.id}`),
      ...facts
        .filter((f) => factOk(f) && !shown.has(f.text))
        .sort((a, b) =>
          (b.occurred_at ?? b.created_at).localeCompare(
            a.occurred_at ?? a.created_at,
          ),
        )
        .map((f) => `f:${f.id}`),
    ];
    return ranked
      .slice(0, limit)
      .map((k, i) => toHit(k, 1 / (i + 1)))
      .filter((h): h is RecallHit => !!h);
  }

  const lists: string[][] = [];

  // 1. Keyword: FTS5 bm25
  const match = ftsQuery(query);
  if (match) {
    const fk = d
      .prepare(
        `SELECT fact_id AS id FROM facts_fts WHERE facts_fts MATCH ? AND bank IN (${ph}) ORDER BY bm25(facts_fts) LIMIT 50`,
      )
      .all(match, ...banks) as Array<{ id: string }>;
    const ok = d
      .prepare(
        `SELECT obs_id AS id FROM observations_fts WHERE observations_fts MATCH ? AND bank IN (${ph}) ORDER BY bm25(observations_fts) LIMIT 50`,
      )
      .all(match, ...banks) as Array<{ id: string }>;
    lists.push(fk.map((r) => `f:${r.id}`));
    lists.push(ok.filter((r) => obsById.has(r.id)).map((r) => `o:${r.id}`));
  }

  // 2. Semantic: cosine over stored embeddings
  const embedder = syncEmbedder();
  const withVec =
    !!embedder && [...facts, ...observations].some((r) => r.embedding);
  if (withVec && embedder) {
    const q = (await embed([query], "RETRIEVAL_QUERY"))?.[0];
    if (q) {
      const scored: Array<[string, number]> = [];
      for (const f of facts)
        if (f.embedding)
          scored.push([`f:${f.id}`, dot(q, fromBlob(f.embedding))]);
      for (const o of observations)
        if (o.embedding)
          scored.push([`o:${o.id}`, dot(q, fromBlob(o.embedding))]);
      scored.sort((a, b) => b[1] - a[1]);
      const best = scored[0]?.[1] ?? 0;
      const cutoff = Math.max(
        SEMANTIC_FLOOR[embedder] ?? 0.3,
        best - SEMANTIC_BAND,
      );
      lists.push(
        scored
          .slice(0, 50)
          .filter(([, s]) => s >= cutoff)
          .map(([k]) => k),
      );
    }
  }

  // 3. Graph: entities named in the query, then one hop through shared facts
  const ql = query.toLowerCase();
  const entityRows = d
    .prepare(`SELECT DISTINCT entity FROM fact_entities WHERE bank IN (${ph})`)
    .all(...banks) as Array<{ entity: string }>;
  const seeds = entityRows
    .map((r) => r.entity)
    .filter((e) => {
      const el = e.toLowerCase().replace(/^[@#]/, "");
      return (
        el.length > 1 &&
        new RegExp(
          `(^|[^\\p{L}\\p{N}])[@#]?${escapeRe(el)}($|[^\\p{L}\\p{N}])`,
          "u",
        ).test(ql)
      );
    });
  if (seeds.length) {
    const byEntity = d.prepare(
      `SELECT fact_id FROM fact_entities WHERE entity = ? AND bank IN (${ph})`,
    );
    const direct = new Set<string>();
    for (const e of seeds)
      for (const r of byEntity.all(e, ...banks) as Array<{ fact_id: string }>)
        direct.add(r.fact_id);
    const hop = new Set<string>();
    for (const id of direct) {
      const f = factById.get(id);
      if (!f) continue;
      for (const e of JSON.parse(f.entities) as string[]) {
        if (seeds.includes(e)) continue;
        for (const r of byEntity.all(e, ...banks) as Array<{ fact_id: string }>)
          if (!direct.has(r.fact_id)) hop.add(r.fact_id);
      }
    }
    const recent = (ids: Set<string>) =>
      [...ids]
        .map((id) => factById.get(id))
        .filter((f): f is FactRow => !!f)
        .sort((a, b) =>
          (b.occurred_at ?? b.created_at).localeCompare(
            a.occurred_at ?? a.created_at,
          ),
        )
        .map((f) => f.id);
    const ordered = [...recent(direct), ...recent(hop)];
    const factSet = new Set(ordered);
    const linkedObs = observations
      .filter((o) =>
        (JSON.parse(o.evidence) as Evidence[]).some((e) => factSet.has(e.fact)),
      )
      .sort((a, b) => b.proof_count - a.proof_count)
      .map((o) => `o:${o.id}`);
    lists.push(ordered.map((id) => `f:${id}`));
    lists.push(linkedObs);
  }

  // 4. Temporal: when a range is given, facts in it rank by recency
  if (timed) {
    lists.push(
      facts
        .filter(factOk)
        .sort((a, b) =>
          (b.occurred_at ?? b.created_at).localeCompare(
            a.occurred_at ?? a.created_at,
          ),
        )
        .map((f) => `f:${f.id}`),
    );
  }

  // Reciprocal rank fusion
  const fused = new Map<string, number>();
  for (const list of lists) {
    list.forEach((key, rank) => {
      fused.set(key, (fused.get(key) ?? 0) + 1 / (RRF_K + rank + 1));
    });
  }
  // A belief ranks at least as high as its best evidence: it inherits that
  // score on top of its own. A fact that only repeats a belief is dropped.
  const beliefTexts = new Set<string>();
  for (const o of observations) {
    let best = 0;
    for (const e of JSON.parse(o.evidence) as Evidence[])
      best = Math.max(best, fused.get(`f:${e.fact}`) ?? 0);
    if (best > 0) fused.set(`o:${o.id}`, (fused.get(`o:${o.id}`) ?? 0) + best);
    if (fused.has(`o:${o.id}`)) beliefTexts.add(o.text);
  }
  for (const key of [...fused.keys()]) {
    if (
      key.startsWith("f:") &&
      beliefTexts.has(factById.get(key.slice(2))?.text ?? "")
    )
      fused.delete(key);
  }

  return [...fused.entries()]
    .filter(([key]) => {
      const id = key.slice(2);
      if (key.startsWith("o:")) {
        const o = obsById.get(id);
        return !!o && obsOk(o);
      }
      const f = factById.get(id);
      return !!f && factOk(f);
    })
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k, s]) => toHit(k, s))
    .filter((h): h is RecallHit => !!h);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function formatHit(h: RecallHit): string {
  const day = h.when?.slice(0, 10);
  if (h.type === "observation")
    return `[belief ×${h.proofCount ?? 0}] ${h.text}`;
  return `[${h.kind === "experience" ? "experience" : "fact"}${day ? ` ${day}` : ""}] ${h.text}`;
}

// ============================================================================
// Observations: consolidation
// ============================================================================

interface ObsOp {
  op: "create" | "refine" | "retire";
  id?: string;
  text?: string;
  evidence: Evidence[];
}

function buildConsolidatePrompt(
  scopeRule: string,
  newFacts: FactRow[],
  candidates: ObsRow[],
): string {
  const factLines = newFacts
    .map(
      (f) =>
        `- [${f.id}] (${f.kind}, ${(f.occurred_at ?? f.created_at).slice(0, 10)}) ${f.text}`,
    )
    .join("\n");
  const obsLines = candidates.length
    ? candidates
        .map((o) => `- [${o.id}] (proof ${o.proof_count}) ${o.text}`)
        .join("\n")
    : "(none)";
  return `You maintain the beliefs ("observations") of a Slack assistant's memory. Each observation is a durable, deduplicated belief backed by evidence from facts.

## Existing observations that may be related
${obsLines}

## New facts
${factLines}

## Task
Fold the new facts into the observations. Output a JSON array of operations:
- {"op": "create", "text": "<belief>", "evidence": [{"fact": "<fact id>", "quote": "<exact words from that fact>"}]}
- {"op": "refine", "id": "<observation id>", "text": "<updated belief>", "evidence": [...new supporting facts...]}
- {"op": "retire", "id": "<observation id>", "evidence": [...facts that contradict it...]}

## Rules
- Prefer refine over create: when a fact restates, extends, or narrows an existing observation, refine it. A refined text keeps what is still true and adds what is new.
- When a fact contradicts an observation, refine it to the newer truth, or retire it if nothing of it holds.
- Every op cites the facts it rests on. quote is a short exact substring of the cited fact.
${scopeRule}
- Each observation is one short line, written as a plain statement without provenance.
- Facts that support nothing durable need no op.
- Output ONLY the JSON array; [] if nothing changes.`;
}

const SCOPE_RULES: Record<"global" | "user", string> = {
  global:
    "- Keep only beliefs useful across every session: team-wide decisions, dates, infrastructure, processes. Skip one user's private preferences and session chatter.",
  user: '- Keep durable beliefs about this one person: role, expertise, preferences, ongoing projects, explicit "remember this" requests. Skip one-off tasks.',
};

function parseOps(response: string): ObsOp[] | null {
  const arr = parseJsonArray(response);
  if (!arr) return null;
  const ops: ObsOp[] = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (r.op !== "create" && r.op !== "refine" && r.op !== "retire") continue;
    const evidence = Array.isArray(r.evidence)
      ? (r.evidence as Array<Record<string, unknown>>)
          .filter((e) => e && typeof e.fact === "string")
          .map((e) => ({
            fact: String(e.fact),
            quote: typeof e.quote === "string" ? e.quote : "",
          }))
      : [];
    ops.push({
      op: r.op,
      id: typeof r.id === "string" ? r.id : undefined,
      text:
        typeof r.text === "string" ? r.text.trim().slice(0, 300) : undefined,
      evidence,
    });
  }
  return ops;
}

function upsertObsFts(id: string, bank: string, text: string | null) {
  const d = db();
  d.prepare("DELETE FROM observations_fts WHERE obs_id = ?").run(id);
  if (text !== null)
    d.prepare(
      "INSERT INTO observations_fts (text, obs_id, bank) VALUES (?, ?, ?)",
    ).run(text, id, bank);
}

/** Keep only evidence that cites a known fact; fix quotes that aren't in it. */
function verifyEvidence(
  evidence: Evidence[],
  facts: Map<string, FactRow>,
): Evidence[] {
  const out: Evidence[] = [];
  const seen = new Set<string>();
  for (const e of evidence) {
    const f = facts.get(e.fact);
    if (!f || seen.has(e.fact)) continue;
    seen.add(e.fact);
    const quote =
      e.quote && f.text.includes(e.quote) ? e.quote : f.text.slice(0, 160);
    out.push({ fact: e.fact, quote });
  }
  return out;
}

function createObservation(
  bank: string,
  text: string,
  evidence: Evidence[],
  at = now(),
): string {
  const id = `o_${sha(`${bank}:${text}:${at}:${Math.random()}`)}`;
  db()
    .prepare(
      "INSERT INTO observations (id, bank, text, evidence, proof_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(id, bank, text, JSON.stringify(evidence), evidence.length, at, at);
  upsertObsFts(id, bank, text);
  return id;
}

/**
 * Fold unconsolidated facts into observations. Facts stay recallable either
 * way; this only decides which beliefs they support.
 */
async function consolidateObservations(
  bank: string,
  kind: "global" | "user",
  llm: Llm,
): Promise<number> {
  const d = db();
  const newFacts = d
    .prepare(
      "SELECT id, bank, kind, text, entities, occurred_at, created_at, embedding FROM facts WHERE bank = ? AND consolidated = 0 ORDER BY created_at LIMIT 40",
    )
    .all(bank) as unknown as FactRow[];
  if (newFacts.length === 0) return 0;

  // Candidate observations: recall per new fact, capped.
  const candidateIds = new Set<string>();
  for (const f of newFacts) {
    for (const h of await bankRecall([bank], f.text, { limit: 6 }))
      if (h.type === "observation") candidateIds.add(h.id);
    if (candidateIds.size >= 40) break;
  }
  const obsStmt = d.prepare(
    "SELECT id, bank, text, evidence, proof_count, updated_at, embedding FROM observations WHERE id = ? AND status = 'active'",
  );
  const candidates = [...candidateIds]
    .map((id) => obsStmt.get(id) as unknown as ObsRow | undefined)
    .filter((o): o is ObsRow => !!o);

  const response = await llm(
    buildConsolidatePrompt(SCOPE_RULES[kind], newFacts, candidates),
  );
  const ops = parseOps(response);
  if (!ops) {
    console.warn(
      `[memory-bank] WARNING: Consolidation output for ${bank} was not JSON; facts stay pending`,
    );
    return 0;
  }

  const factMap = new Map(newFacts.map((f) => [f.id, f]));
  // Evidence may also cite older facts the model saw through observations.
  const lookup = d.prepare(
    "SELECT id, bank, kind, text, entities, occurred_at, created_at, embedding FROM facts WHERE id = ? AND bank = ?",
  );
  for (const op of ops)
    for (const e of op.evidence)
      if (!factMap.has(e.fact)) {
        const f = lookup.get(e.fact, bank) as unknown as FactRow | undefined;
        if (f) factMap.set(f.id, f);
      }

  const toEmbed: Array<{ id: string; text: string }> = [];
  let applied = 0;
  tx(() => {
    const at = now();
    for (const op of ops) {
      const evidence = verifyEvidence(op.evidence, factMap);
      if (op.op === "create") {
        if (!op.text || evidence.length === 0) continue;
        toEmbed.push({
          id: createObservation(bank, op.text, evidence, at),
          text: op.text,
        });
        applied++;
        continue;
      }
      const existing = op.id
        ? (obsStmt.get(op.id) as unknown as ObsRow | undefined)
        : undefined;
      if (!existing || existing.bank !== bank) continue;
      const merged = [...(JSON.parse(existing.evidence) as Evidence[])];
      for (const e of evidence)
        if (!merged.some((m) => m.fact === e.fact)) merged.push(e);
      if (op.op === "retire") {
        d.prepare(
          "UPDATE observations SET status = 'retired', evidence = ?, updated_at = ? WHERE id = ?",
        ).run(JSON.stringify(merged), at, existing.id);
        upsertObsFts(existing.id, bank, null);
      } else {
        const text = op.text || existing.text;
        const supporting = merged.length;
        d.prepare(
          "UPDATE observations SET text = ?, evidence = ?, proof_count = ?, updated_at = ?, embedding = CASE WHEN text = ? THEN embedding ELSE NULL END WHERE id = ?",
        ).run(text, JSON.stringify(merged), supporting, at, text, existing.id);
        upsertObsFts(existing.id, bank, text);
        if (text !== existing.text) toEmbed.push({ id: existing.id, text });
      }
      applied++;
    }
    const done = d.prepare("UPDATE facts SET consolidated = 1 WHERE id = ?");
    for (const f of newFacts) done.run(f.id);
  });
  await embedRows("observations", toEmbed);
  logVerbose(
    `[memory-bank] Consolidated ${newFacts.length} fact(s) into ${applied} observation change(s) for ${bank}`,
  );
  return applied;
}

// ============================================================================
// MEMORY.md: render from observations, sync hand edits back
// ============================================================================

const MAX_RENDER_CHARS = 5500;
const MAX_RENDER_BULLETS = 30;

function bullets(content: string): string[] {
  return content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- ") || l.startsWith("* "))
    .map((l) => l.slice(2).trim())
    .filter((l) => l && !l.startsWith("(example)"));
}

function readFileOr(file: string): string | null {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Bring hand edits of MEMORY.md into the bank: bullets with no matching
 * observation become manual observations (backed by a manual fact), and
 * rendered observations whose bullet was deleted are retired. A file that
 * matches the last render is left alone.
 */
export function syncMemoryFile(bank: string, file: string): void {
  const content = readFileOr(file);
  if (content === null) return;
  const hash = sha(content);
  if (getMeta(`rendered:${bank}`) === hash) return;

  const d = db();
  const active = d
    .prepare(
      "SELECT id, text, evidence FROM observations WHERE bank = ? AND status = 'active'",
    )
    .all(bank) as Array<{ id: string; text: string; evidence: string }>;
  const lastRendered = new Set(
    JSON.parse(getMeta(`rendered-ids:${bank}`) ?? "[]") as string[],
  );
  const inFile = bullets(content);
  const fileSet = new Set(inFile);
  const known = new Set(active.map((o) => o.text));
  const at = now();
  let added = 0;
  let retired = 0;

  tx(() => {
    for (const text of inFile) {
      if (known.has(text)) continue;
      const factId = `manual:${sha(`${bank}:${text}`)}`;
      insertFact(
        bank,
        factId,
        { text, kind: "world", entities: [], occurred_at: null },
        "manual",
        at,
        1,
      );
      createObservation(
        bank,
        text,
        [{ fact: factId, quote: text.slice(0, 160) }],
        at,
      );
      known.add(text);
      added++;
    }
    for (const o of active) {
      if (lastRendered.has(o.id) && !fileSet.has(o.text)) {
        d.prepare(
          "UPDATE observations SET status = 'retired', updated_at = ? WHERE id = ?",
        ).run(at, o.id);
        upsertObsFts(o.id, bank, null);
        // A hand-written bullet's only record is its manual fact: drop it too.
        for (const e of JSON.parse(o.evidence) as Evidence[]) {
          if (!e.fact.startsWith("manual:")) continue;
          d.prepare("DELETE FROM facts WHERE id = ? AND bank = ?").run(
            e.fact,
            bank,
          );
          d.prepare("DELETE FROM facts_fts WHERE fact_id = ?").run(e.fact);
          d.prepare(
            "DELETE FROM fact_entities WHERE fact_id = ? AND bank = ?",
          ).run(e.fact, bank);
        }
        retired++;
      }
    }
    setMeta(`rendered:${bank}`, hash);
  });
  if (added || retired)
    logVerbose(
      `[memory-bank] Synced ${file}: ${added} manual bullet(s) added, ${retired} retired`,
    );
}

/** Rewrite MEMORY.md from the strongest active observations. */
export function renderMemoryFile(
  bank: string,
  file: string,
  header: string,
): void {
  const rows = db()
    .prepare(
      "SELECT id, text FROM observations WHERE bank = ? AND status = 'active' ORDER BY proof_count DESC, updated_at DESC",
    )
    .all(bank) as Array<{ id: string; text: string }>;
  const picked: Array<{ id: string; text: string }> = [];
  let size = 0;
  for (const r of rows) {
    if (
      picked.length >= MAX_RENDER_BULLETS ||
      size + r.text.length + 3 > MAX_RENDER_CHARS
    )
      break;
    picked.push(r);
    size += r.text.length + 3;
  }
  const content = `${header}\n\n${picked.map((r) => `- ${r.text}`).join("\n")}\n`;
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, "utf-8");
  renameSync(tmp, file);
  setMeta(`rendered:${bank}`, sha(content));
  setMeta(`rendered-ids:${bank}`, JSON.stringify(picked.map((r) => r.id)));
}

// ============================================================================
// Entry point used by memory-store: retain, consolidate, render
// ============================================================================

export interface BankFile {
  bank: string;
  kind: "global" | "user";
  file: string;
  header: string;
}

/**
 * Retain the inbox, and once enough facts wait (or `force`), fold them into
 * observations and re-render MEMORY.md.
 */
export function bankConsolidate(
  target: BankFile,
  llm: Llm,
  threshold: number,
  force = false,
): Promise<void> {
  return withBankLock(target.bank, async () => {
    syncMemoryFile(target.bank, target.file);
    await bankRetain(target.bank, llm);
    await backfillEmbeddings(target.bank);
    const waiting = db()
      .prepare(
        "SELECT COUNT(*) AS n FROM facts WHERE bank = ? AND consolidated = 0",
      )
      .get(target.bank) as { n: number };
    if (!force && Number(waiting.n) < threshold) {
      logVerbose(
        `[memory-bank] ${waiting.n}/${threshold} facts waiting for ${target.bank} — consolidation deferred`,
      );
      return;
    }
    const changes = await consolidateObservations(
      target.bank,
      target.kind,
      llm,
    );
    if (changes > 0 || !readFileOr(target.file))
      renderMemoryFile(target.bank, target.file, target.header);
  });
}

/**
 * One-time import of a scope's legacy files: MEMORY.md bullets become
 * manual observations, and the unconsumed pending.jsonl lines join the inbox.
 */
export function importLegacy(target: BankFile, pendingFile: string): void {
  const key = `imported:${target.bank}`;
  if (getMeta(key)) return;
  syncMemoryFile(target.bank, target.file);
  const pending = readFileOr(pendingFile);
  if (pending) {
    const items: InboxItem[] = [];
    for (const line of pending.split("\n")) {
      if (!line.trim()) continue;
      try {
        const p = JSON.parse(line) as {
          id?: string;
          text?: string;
          sourceSession?: string;
          timestamp?: string;
        };
        if (!p.text?.trim()) continue;
        items.push({
          id: p.id ?? `legacy:${sha(line)}`,
          text: p.text,
          source: p.sourceSession ?? "legacy",
          timestamp: p.timestamp ?? now(),
        });
      } catch {}
    }
    if (items.length) bankPropose(target.bank, items);
  }
  setMeta(key, now());
}

// ============================================================================
// Reflect
// ============================================================================

export async function bankReflect(
  banks: string[],
  question: string,
  llm: Llm,
  opts: RecallOptions = {},
): Promise<{ answer: string; hits: RecallHit[] }> {
  const hits = await bankRecall(banks, question, { limit: 30, ...opts });
  if (hits.length === 0)
    return { answer: "Nothing in memory bears on this question.", hits };
  const lines = hits.map((h, i) => `[${i + 1}] ${formatHit(h)}`).join("\n");
  const prompt = `You are the reflective memory of a Slack assistant. Reason over the memories below to answer the question. Beliefs (with a proof count) are consolidated from many facts; facts and experiences are single records with dates.

## Memories
${lines}

## Question
${question}

## Rules
- Answer from these memories only. Connect them: patterns, causes, changes over time, risks.
- Cite memories inline as [n].
- Where memories conflict, prefer the newer and the better-supported one, and say so.
- If they don't answer the question, say what is missing.
- Be concise.`;
  return { answer: (await llm(prompt)).trim(), hits };
}
