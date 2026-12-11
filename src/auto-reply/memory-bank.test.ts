import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "relay01-bank-test-"));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    default: { ...actual, homedir: () => tmpHome },
    homedir: () => tmpHome,
  };
});

const bank = await import("./memory-bank.js");
const store = await import("./memory-store.js");

const MEMORY_BASE = store.MEMORY_BASE;
const globalFile = path.join(MEMORY_BASE, "global", "MEMORY.md");

/** Fake LLM: answers retain prompts with `retain`, consolidation prompts with `consolidate`. */
function fakeLlm(handlers: {
  retain?: (prompt: string) => unknown[] | string;
  consolidate?: (prompt: string) => unknown[] | string;
  other?: (prompt: string) => string;
}) {
  const calls: string[] = [];
  const llm = async (prompt: string) => {
    calls.push(prompt);
    const pick = prompt.includes("turn notes from")
      ? handlers.retain
      : prompt.includes('beliefs ("observations")')
        ? handlers.consolidate
        : handlers.other;
    const out = pick ? pick(prompt) : "[]";
    return typeof out === "string" ? out : JSON.stringify(out);
  };
  return { llm, calls };
}

function factIds(prompt: string): string[] {
  return [...prompt.matchAll(/^- \[([^\]]+)\] \((?:world|experience)/gm)].map(
    (m) => m[1],
  );
}

beforeEach(async () => {
  process.env.USE_MEMORY_BANK = "true";
  bank.closeMemoryBank();
  await fs.rm(MEMORY_BASE, { recursive: true, force: true });
});

afterEach(() => {
  bank.setEmbedder(undefined);
});

afterAll(async () => {
  delete process.env.USE_MEMORY_BANK;
  bank.closeMemoryBank();
  await fs.rm(tmpHome, { recursive: true, force: true });
});

describe("retain", () => {
  it("turns proposals into typed facts with entities and time", async () => {
    bank.bankPropose("global", [
      {
        id: "a",
        text: "Alice moved Atlas to Postgres yesterday",
        source: "#eng",
        timestamp: "2026-06-02T10:00:00Z",
      },
    ]);
    const { llm } = fakeLlm({
      retain: () => [
        {
          source: 0,
          text: "Alice migrated Atlas to Postgres on 2026-06-01.",
          kind: "world",
          entities: ["Alice", "Atlas", "Postgres"],
          occurred_at: "2026-06-01",
        },
        {
          source: 0,
          text: "The assistant helped write the Atlas migration script.",
          kind: "experience",
          entities: ["Atlas"],
        },
      ],
    });
    expect(await bank.bankRetain("global", llm)).toBe(2);
    const hits = await bank.bankRecall(["global"], "postgres migration");
    expect(hits[0]).toMatchObject({
      type: "fact",
      kind: "world",
      when: "2026-06-01T00:00:00.000Z",
    });
    expect(bank.bankPendingCount("global")).toBe(2); // facts wait for consolidation
    // Retaining again does nothing: the inbox item is marked retained.
    expect(await bank.bankRetain("global", llm)).toBe(0);
  });

  it("keeps each note as a world fact when the LLM output is not JSON", async () => {
    bank.bankPropose("global", [
      {
        id: "a",
        text: "Deploys freeze on Fridays",
        source: "#eng",
        timestamp: "2026-06-02T10:00:00Z",
      },
    ]);
    const { llm } = fakeLlm({ retain: () => "sorry, I can't" });
    expect(await bank.bankRetain("global", llm)).toBe(1);
    expect((await bank.bankRecall(["global"], "deploys friday"))[0].text).toBe(
      "Deploys freeze on Fridays",
    );
  });

  it("skips duplicate proposal ids", () => {
    const item = {
      id: "dup",
      text: "x fact",
      source: "#a",
      timestamp: "2026-01-01T00:00:00Z",
    };
    expect(bank.bankPropose("global", [item])).toBe(1);
    expect(bank.bankPropose("global", [item])).toBe(0);
  });

  it("offers known entity names to the extractor", async () => {
    bank.bankPropose("global", [
      { id: "a", text: "one", source: "#a", timestamp: "2026-01-01T00:00:00Z" },
    ]);
    const first = fakeLlm({
      retain: () => [
        { source: 0, text: "Project Atlas exists.", entities: ["Atlas"] },
      ],
    });
    await bank.bankRetain("global", first.llm);
    bank.bankPropose("global", [
      { id: "b", text: "two", source: "#a", timestamp: "2026-01-02T00:00:00Z" },
    ]);
    const second = fakeLlm({ retain: () => [] });
    await bank.bankRetain("global", second.llm);
    expect(second.calls[0]).toContain("Atlas");
  });
});

describe("recall", () => {
  async function seed() {
    bank.bankPropose("global", [
      {
        id: "1",
        text: "n1",
        source: "#eng",
        timestamp: "2026-03-01T00:00:00Z",
      },
      {
        id: "2",
        text: "n2",
        source: "#eng",
        timestamp: "2026-06-01T00:00:00Z",
      },
      {
        id: "3",
        text: "n3",
        source: "#eng",
        timestamp: "2026-06-05T00:00:00Z",
      },
    ]);
    const { llm } = fakeLlm({
      retain: () => [
        {
          source: 0,
          text: "Bob leads the Atlas project.",
          entities: ["Bob", "Atlas"],
          occurred_at: "2026-03-01",
        },
        {
          source: 1,
          text: "Atlas ships to customers in July.",
          entities: ["Atlas"],
          occurred_at: "2026-06-01",
        },
        {
          source: 2,
          text: "The office coffee machine broke.",
          entities: ["Office"],
          occurred_at: "2026-06-05",
        },
      ],
    });
    await bank.bankRetain("global", llm);
  }

  it("follows entities one hop: asking about Bob finds Atlas facts", async () => {
    await seed();
    const texts = (await bank.bankRecall(["global"], "what is Bob doing?")).map(
      (h) => h.text,
    );
    expect(texts[0]).toBe("Bob leads the Atlas project.");
    expect(texts).toContain("Atlas ships to customers in July.");
    expect(texts).not.toContain("The office coffee machine broke.");
  });

  it("filters by date range", async () => {
    await seed();
    const june = await bank.bankRecall(["global"], "", {
      from: "2026-06-01",
      to: "2026-06-30",
    });
    expect(june.map((h) => h.text).sort()).toEqual([
      "Atlas ships to customers in July.",
      "The office coffee machine broke.",
    ]);
    const juneAtlas = await bank.bankRecall(["global"], "Atlas", {
      from: "2026-06-01",
      to: "2026-06-03",
    });
    expect(juneAtlas.map((h) => h.text)).toEqual([
      "Atlas ships to customers in July.",
    ]);
  });

  it("uses embeddings for matches with no shared words", async () => {
    // Fake embedder: one dimension per topic.
    bank.setEmbedder(async (texts) =>
      texts.map((t) => {
        const v = /coffee|espresso|caffeine/i.test(t) ? [1, 0] : [0, 1];
        return Float32Array.from(v);
      }),
    );
    await seed();
    const hits = await bank.bankRecall(["global"], "espresso");
    expect(hits[0].text).toBe("The office coffee machine broke.");
  });

  it("never reads across banks", async () => {
    bank.bankPropose("user:U1", [
      {
        id: "u",
        text: "secret",
        source: "@al",
        timestamp: "2026-01-01T00:00:00Z",
      },
    ]);
    const { llm } = fakeLlm({
      retain: () => [
        { source: 0, text: "Al is allergic to peanuts.", entities: ["Al"] },
      ],
    });
    await bank.bankRetain("user:U1", llm);
    expect(await bank.bankRecall(["global"], "peanuts")).toEqual([]);
    expect(await bank.bankRecall(["user:U1"], "peanuts")).toHaveLength(1);
  });
});

describe("consolidation and MEMORY.md", () => {
  const target = () => ({
    bank: "global",
    kind: "global" as const,
    file: globalFile,
    header: "# Global memory",
  });

  it("creates, refines and retires observations, and renders MEMORY.md", async () => {
    bank.bankPropose("global", [
      {
        id: "1",
        text: "n1",
        source: "#eng",
        timestamp: "2026-03-01T00:00:00Z",
      },
      {
        id: "2",
        text: "n2",
        source: "#eng",
        timestamp: "2026-03-02T00:00:00Z",
      },
    ]);
    let round = 0;
    const { llm } = fakeLlm({
      retain: () =>
        round === 0
          ? [
              {
                source: 0,
                text: "Demo day is on Fridays.",
                entities: ["Demo day"],
              },
              {
                source: 1,
                text: "Demo day is on Fridays at 3pm.",
                entities: ["Demo day"],
              },
            ]
          : [
              {
                source: 0,
                text: "Demo day moved to Thursdays.",
                entities: ["Demo day"],
              },
            ],
      consolidate: (prompt) => {
        const ids = factIds(prompt);
        if (round === 0)
          return [
            {
              op: "create",
              text: "Demo day is Fridays at 3pm.",
              evidence: ids.map((fact) => ({ fact, quote: "Demo day" })),
            },
          ];
        const obs = prompt.match(/^- \[(o_[^\]]+)\]/m)?.[1];
        return [
          {
            op: "refine",
            id: obs,
            text: "Demo day is Thursdays at 3pm.",
            evidence: [{ fact: ids[0], quote: "not in the fact" }],
          },
          {
            op: "create",
            text: "Bogus belief with no evidence.",
            evidence: [{ fact: "nope", quote: "x" }],
          },
        ];
      },
    });

    await bank.bankConsolidate(target(), llm, 2);
    expect(await fs.readFile(globalFile, "utf-8")).toBe(
      "# Global memory\n\n- Demo day is Fridays at 3pm.\n",
    );
    const [first] = await bank.bankRecall(["global"], "demo day");
    expect(first).toMatchObject({ type: "observation", proofCount: 2 });

    round = 1;
    bank.bankPropose("global", [
      {
        id: "3",
        text: "n3",
        source: "#eng",
        timestamp: "2026-04-01T00:00:00Z",
      },
    ]);
    await bank.bankConsolidate(target(), llm, 1);
    expect(await fs.readFile(globalFile, "utf-8")).toBe(
      "# Global memory\n\n- Demo day is Thursdays at 3pm.\n",
    );
    const [refined] = await bank.bankRecall(["global"], "demo day thursdays");
    expect(refined).toMatchObject({
      type: "observation",
      proofCount: 3,
      text: "Demo day is Thursdays at 3pm.",
    });
  });

  it("waits for the threshold unless forced", async () => {
    bank.bankPropose("global", [
      {
        id: "1",
        text: "n1",
        source: "#eng",
        timestamp: "2026-03-01T00:00:00Z",
      },
    ]);
    const { llm, calls } = fakeLlm({
      retain: () => [{ source: 0, text: "Fact one." }],
    });
    await bank.bankConsolidate(target(), llm, 5);
    expect(calls).toHaveLength(1); // retain only
    await bank.bankConsolidate(target(), llm, 5, true);
    expect(calls).toHaveLength(2);
  });

  it("syncs hand edits: new bullets become observations, deleted ones retire", async () => {
    await fs.mkdir(path.dirname(globalFile), { recursive: true });
    await fs.writeFile(
      globalFile,
      "# Global memory\n\n- Standup is at 9am.\n- (example) ignored.\n",
    );
    bank.syncMemoryFile("global", globalFile);
    expect((await bank.bankRecall(["global"], "standup"))[0]).toMatchObject({
      type: "observation",
      text: "Standup is at 9am.",
    });

    bank.renderMemoryFile("global", globalFile, "# Global memory");
    await fs.writeFile(globalFile, "# Global memory\n\n- Retro is monthly.\n");
    bank.syncMemoryFile("global", globalFile);
    const texts = (await bank.bankRecall(["global"], "")).map((h) => h.text);
    expect(texts).toContain("Retro is monthly.");
    expect(texts).not.toContain("Standup is at 9am.");
  });
});

describe("reflect", () => {
  it("reasons over recalled memories with numbered citations", async () => {
    bank.bankPropose("global", [
      { id: "1", text: "n", source: "#eng", timestamp: "2026-03-01T00:00:00Z" },
    ]);
    const { llm, calls } = fakeLlm({
      retain: () => [
        {
          source: 0,
          text: "The launch depends on the Atlas API.",
          entities: ["Atlas"],
        },
      ],
      other: () => "The launch is at risk if Atlas slips [1].",
    });
    await bank.bankRetain("global", llm);
    const { answer, hits } = await bank.bankReflect(
      ["global"],
      "What risks does the launch face?",
      llm,
    );
    expect(answer).toBe("The launch is at risk if Atlas slips [1].");
    expect(hits).toHaveLength(1);
    expect(calls.at(-1)).toContain("[1] [fact");
  });

  it("does not call the LLM when nothing is remembered", async () => {
    const { llm, calls } = fakeLlm({});
    const { answer } = await bank.bankReflect(["global"], "anything?", llm);
    expect(answer).toMatch(/Nothing in memory/);
    expect(calls).toHaveLength(0);
  });
});

describe("memory-store with USE_MEMORY_BANK", () => {
  it("imports legacy MEMORY.md and pending.jsonl once", async () => {
    await fs.mkdir(path.dirname(globalFile), { recursive: true });
    await fs.writeFile(globalFile, "# Global memory\n\n- Old fact.\n");
    await fs.writeFile(
      path.join(MEMORY_BASE, "global", "pending.jsonl"),
      `${JSON.stringify({ id: "p1", text: "Pending fact", sourceSession: "#a", timestamp: "2026-01-01T00:00:00Z" })}\n`,
    );
    expect(await store.pendingCount({ kind: "global" })).toBe(1);
    expect(await store.searchMemoryFacts({ kind: "global" }, "old")).toEqual([
      "[belief ×1] Old fact.",
    ]);
  });

  it("proposes, retains and consolidates through the existing API", async () => {
    const { llm } = fakeLlm({
      retain: (prompt) => {
        const n = (prompt.match(/^\d+\. /gm) ?? []).length;
        return Array.from({ length: n }, (_, i) => ({
          source: i,
          text: `Team fact ${i}.`,
          entities: ["Team"],
        }));
      },
      consolidate: (prompt) =>
        factIds(prompt).map((fact, i) => ({
          op: "create",
          text: `Belief ${i}.`,
          evidence: [{ fact, quote: "Team" }],
        })),
    });
    const facts = Array.from({ length: 10 }, (_, i) => ({
      id: `f${i}`,
      text: `note ${i}`,
      sourceSession: "#eng",
      timestamp: "2026-05-01T00:00:00Z",
    }));
    await store.proposeGlobalFacts(facts);
    await store.maybeConsolidateGlobalMemory(llm);
    const memory = await store.loadGlobalMemory();
    expect(memory).toContain("- Belief 0.");
    expect(memory?.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(
      10,
    );
    expect(await store.pendingCount({ kind: "global" })).toBe(0);
  });
});

describe("embedder bookkeeping", () => {
  const topic = (t: string) =>
    Float32Array.from(/coffee/i.test(t) ? [1, 0] : [0, 1]);

  it("backfills rows that have no vector yet", async () => {
    bank.bankPropose("global", [
      { id: "1", text: "n", source: "#a", timestamp: "2026-01-01T00:00:00Z" },
    ]);
    const { llm } = fakeLlm({
      retain: () => [{ source: 0, text: "The coffee machine broke." }],
    });
    await bank.bankRetain("global", llm); // no embedder yet: stored without a vector
    let embedded = 0;
    bank.setEmbedder(async (texts) => {
      embedded += texts.length;
      return texts.map(topic);
    });
    expect(await bank.backfillEmbeddings("global")).toBe(1);
    expect(await bank.backfillEmbeddings("global")).toBe(0);
    expect(embedded).toBe(1);
  });

  it("clears stored vectors when the embedder changes", async () => {
    process.env.MEMORY_EMBEDDINGS = "local";
    try {
      bank.setEmbedder(async (texts) => texts.map(topic));
      bank.bankPropose("global", [
        { id: "1", text: "n", source: "#a", timestamp: "2026-01-01T00:00:00Z" },
      ]);
      const { llm } = fakeLlm({
        retain: () => [{ source: 0, text: "The coffee machine broke." }],
      });
      await bank.bankRetain("global", llm); // embedded by "test"
      bank.setEmbedder(undefined);
      expect(bank.embedderId()).toBe("local:omnideberta-100m-a30m:768");
      // Switching to the local model must not compare against the test vectors.
      process.env.MEMORY_EMBED_MODEL_DIR = path.join(tmpHome, "no-model");
      expect(await bank.bankRecall(["global"], "espresso")).toEqual([]);
      bank.setEmbedder(async (texts) => texts.map(topic));
      expect(await bank.backfillEmbeddings("global")).toBe(1);
    } finally {
      delete process.env.MEMORY_EMBEDDINGS;
      delete process.env.MEMORY_EMBED_MODEL_DIR;
    }
  });
});

describe("ftsQuery", () => {
  it("drops question words and fillers", () => {
    expect(bank.ftsQuery("can I ship code over the holidays?")).toBe(
      '"ship" OR "code" OR "over" OR "holidays"',
    );
    expect(bank.ftsQuery("who is it?")).toBeNull();
  });
});
