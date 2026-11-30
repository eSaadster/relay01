import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  type Conversation,
  type Cursor,
  defineDoc,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import type { DurableHost, SessionEntry } from "./durable.js";
import {
  maybeConsolidateGlobalMemory,
  maybeConsolidateUserMemory,
  type ProposedFact,
  proposeGlobalFacts,
  proposeUserFacts,
} from "./memory-store.js";
import type { Scratchpad } from "./pi-agent-scratchpad.js";
import { loadScratchpad, saveScratchpad } from "./pi-agent-scratchpad.js";
import {
  callSummarizerWithAgent,
  type SummarizeOptions,
  type SummarizeResult,
  summarizeSession,
} from "./pi-agent-summarizer.js";

const ctx = BACKGROUND_CONTEXT;

export const IDLE_MS = 2 * 60 * 60 * 1000;
export const BACKLOG_THRESHOLD = 100;
export const WINDOW_SIZE = 150;
const SKIPPED_KINDS = new Set(["pi.compaction"]);

export interface Window {
  from: number;
  to: number;
}

export interface HarvestState {
  harvestedTo: number;
  inFlight?: Window;
}

export const HarvestCursor = defineDoc<{
  harvestedTo: number;
  inFlight?: { from: number; to: number };
}>({
  kind: "relay01.harvest-cursor",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ harvestedTo: 0 }),
});

export interface WindowEntry {
  id: number;
  messages: Message[];
}

export function harvestable(entry: EntryRecord): WindowEntry | undefined {
  if (SKIPPED_KINDS.has(entry.kind)) return undefined;
  const messages = (entry.model ?? []).filter(
    (m) => m.role === "user" || m.role === "assistant",
  );
  return messages.length ? { id: Number(entry.id), messages } : undefined;
}

export function planWindow(
  entries: readonly WindowEntry[],
  max = WINDOW_SIZE,
): { window: Window; messages: Message[] } | undefined {
  const messages: Message[] = [];
  let to = 0;
  for (const entry of entries) {
    if (messages.length && messages.length + entry.messages.length > max) break;
    messages.push(...entry.messages);
    to = entry.id;
  }
  if (!entries.length) return undefined;
  return { window: { from: entries[0].id, to }, messages };
}

export function proposalId(
  conversationId: string,
  window: Window,
  n: number,
): string {
  return `${conversationId}:${window.from}-${window.to}:${n}`;
}

export interface HarvesterDeps {
  summarize?: (
    messages: Message[],
    existing: Scratchpad | null,
    options: SummarizeOptions,
  ) => Promise<SummarizeResult>;
  consolidateLlm?: (prompt: string) => Promise<string>;
  idleMs?: number;
  threshold?: number;
  windowSize?: number;
}

export class Harvester {
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private closed = false;

  constructor(
    private host: DurableHost,
    private deps: HarvesterDeps = {},
  ) {}

  async startup(): Promise<void> {
    for (const key of this.host.sessions.keys()) {
      try {
        const state = await this.state(key);
        if (state?.inFlight) {
          void this.run(key);
          continue;
        }
        const backlog = await this.backlog(key);
        if (backlog >= this.threshold) void this.run(key);
        else if (backlog > 0) this.arm(key);
      } catch (err) {
        console.error(`[harvest ${key}] Could not check the backlog: ${err}`);
      }
    }
  }

  touch(key: string): void {
    if (this.closed) return;
    this.arm(key);
    void this.backlog(key)
      .then((n) => {
        if (n >= this.threshold) return this.run(key);
      })
      .catch((err) =>
        console.error(`[harvest ${key}] Could not check the backlog: ${err}`),
      );
  }

  run(key: string): Promise<void> {
    const live = this.running.get(key);
    if (live) {
      this.again.add(key);
      return live;
    }
    const job = this.drain(key).finally(() => {
      this.running.delete(key);
      if (this.again.delete(key) && !this.closed) void this.run(key);
    });
    this.running.set(key, job);
    return job;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.running.values()]);
  }

  private get threshold() {
    return this.deps.threshold ?? BACKLOG_THRESHOLD;
  }

  private arm(key: string) {
    clearTimeout(this.timers.get(key));
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.run(key);
    }, this.deps.idleMs ?? IDLE_MS);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  private async conversation(key: string) {
    const entry = this.host.sessions.get(key);
    if (!entry) return undefined;
    const conversation = await this.host.harness.conversation(
      entry.conversationId,
      ctx,
    );
    return conversation ? { entry, conversation } : undefined;
  }

  private async state(key: string): Promise<HarvestState | undefined> {
    const found = await this.conversation(key);
    if (!found) return undefined;
    return readCursor(found.conversation);
  }

  private async backlog(key: string): Promise<number> {
    const found = await this.conversation(key);
    if (!found) return 0;
    const { harvestedTo } = await readCursor(found.conversation);
    let count = 0;
    for await (const entry of scan(found.conversation, harvestedTo + 1)) {
      count += entry.messages.length;
      if (count >= this.threshold) break;
    }
    return count;
  }

  private async drain(key: string): Promise<void> {
    try {
      while (!this.closed && (await this.harvestOnce(key))) {}
    } catch (err) {
      console.error(
        `[harvest ${key}] Failed; the cursor stays put for the next try: ${err}`,
      );
    }
  }

  private async harvestOnce(key: string): Promise<boolean> {
    const found = await this.conversation(key);
    if (!found) return false;
    const { entry, conversation } = found;
    const state = await readCursor(conversation);
    const size = this.deps.windowSize ?? WINDOW_SIZE;
    let planned: { window: Window; messages: Message[] } | undefined;
    if (state.inFlight) {
      const entries = await collect(
        conversation,
        state.inFlight.from,
        state.inFlight.to,
      );
      planned = {
        window: state.inFlight,
        messages: entries.flatMap((e) => e.messages),
      };
    } else {
      const entries = await collect(
        conversation,
        state.harvestedTo + 1,
        undefined,
        size,
      );
      planned = planWindow(entries, size);
      if (!planned) return false;
      const window = planned.window;
      await conversation.commit(async (tx) => {
        (await tx.doc(HarvestCursor, conversation.id)).inFlight = { ...window };
      }, ctx);
    }
    await this.harvest(entry, String(conversation.id), planned);
    const done = planned.window.to;
    await conversation.commit(async (tx) => {
      const doc = await tx.doc(HarvestCursor, conversation.id);
      doc.harvestedTo = Math.max(doc.harvestedTo, done);
      delete doc.inFlight;
    }, ctx);
    console.log(
      `[harvest ${key}] Harvested entries ${planned.window.from}-${done} (${planned.messages.length} messages)`,
    );
    return true;
  }

  private async harvest(
    entry: SessionEntry,
    conversationId: string,
    planned: { window: Window; messages: Message[] },
  ) {
    const summarize = this.deps.summarize ?? summarizeSession;
    const llm = this.deps.consolidateLlm ?? callSummarizerWithAgent;
    const existing = await loadScratchpad(entry.folder);
    const result = await summarize(planned.messages, existing, {
      isDm: entry.isDm,
      promoteGlobal: !entry.isDm,
    });
    await saveScratchpad(entry.folder, result);
    const timestamp = new Date().toISOString();
    let n = 0;
    const facts = (texts: string[]): ProposedFact[] =>
      texts.map((text) => ({
        id: proposalId(conversationId, planned.window, n++),
        text,
        sourceSession: entry.folder,
        timestamp,
      }));
    const global = facts(entry.isDm ? [] : result.promote);
    const user = facts(entry.isDm && entry.userId ? result.promoteUser : []);
    if (global.length) {
      await proposeGlobalFacts(global);
      void maybeConsolidateGlobalMemory(llm).catch((err) =>
        console.warn(`[harvest] Global consolidation failed: ${err}`),
      );
    }
    if (user.length && entry.userId) {
      const userId = entry.userId;
      await proposeUserFacts(userId, user);
      void maybeConsolidateUserMemory(userId, llm).catch((err) =>
        console.warn(`[harvest] User consolidation failed: ${err}`),
      );
    }
  }
}

async function readCursor(conversation: Conversation): Promise<HarvestState> {
  return conversation.commit(async (tx) => {
    const doc = await tx.doc(HarvestCursor, conversation.id);
    return {
      harvestedTo: doc.harvestedTo,
      ...(doc.inFlight ? { inFlight: { ...doc.inFlight } } : {}),
    };
  }, ctx);
}

async function* scan(
  conversation: Conversation,
  from: number,
  to?: number,
): AsyncGenerator<WindowEntry> {
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries(
      {
        minEntryId: from as unknown as EntryId,
        ...(to === undefined ? {} : { maxEntryId: to as unknown as EntryId }),
        order: "ascending",
      },
      200,
      cursor,
      ctx,
    );
    for (const record of page.items) {
      const entry = harvestable(record);
      if (entry) yield entry;
    }
    cursor = page.next;
  } while (cursor);
}

async function collect(
  conversation: Conversation,
  from: number,
  to?: number,
  maxMessages = Number.POSITIVE_INFINITY,
): Promise<WindowEntry[]> {
  const entries: WindowEntry[] = [];
  let count = 0;
  for await (const entry of scan(conversation, from, to)) {
    entries.push(entry);
    count += entry.messages.length;
    if (count >= maxMessages) break;
  }
  return entries;
}
