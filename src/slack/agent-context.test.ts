import { describe, expect, it, vi } from "vitest";
import type { AgentApi } from "./agent-api.js";
import {
  type AgentTurnHandle,
  createAgentContext,
  finalRemainder,
  MAX_STREAM_CHARS,
  MAX_STREAM_MS,
  needsRollover,
  textDelta,
} from "./agent-context.js";
import type { SlackContext } from "./slack.js";

describe("stream text helpers", () => {
  it("computes deltas from snapshots and restarts on a new message", () => {
    expect(textDelta("Hel", "Hello", false)).toEqual({
      delta: "lo",
      restarted: false,
    });
    expect(textDelta("Hello", "Next", false)).toEqual({
      delta: "Next",
      restarted: true,
    });
    expect(textDelta("Hello", "Hello world", true).restarted).toBe(true);
  });

  it("only appends what the stream has not shown yet", () => {
    expect(finalRemainder("", "Answer", false)).toBe("Answer");
    expect(finalRemainder("Answer", "Answer", true)).toBe("");
    expect(finalRemainder("Ans", "Answer", true)).toBe("wer");
    expect(finalRemainder("Answer\nMEDIA: /tmp/a.png", "Answer", true)).toBe(
      "",
    );
    expect(finalRemainder("Answer", "_Error: boom_", true)).toBe(
      "\n\n_Error: boom_",
    );
  });

  it("rolls over on size or age", () => {
    expect(needsRollover(MAX_STREAM_CHARS - 10, 5, 0, 0)).toBe(false);
    expect(needsRollover(MAX_STREAM_CHARS - 10, 50, 0, 0)).toBe(true);
    expect(needsRollover(0, 1, 0, MAX_STREAM_MS + 1)).toBe(true);
  });
});

function fakeLegacy(): SlackContext {
  return {
    message: {
      text: "",
      rawText: "",
      user: "U1",
      channel: "D1",
      ts: "1.0",
      attachments: [],
    },
    store: {} as never,
    channels: [],
    users: [],
    respond: vi.fn(async () => {}),
    replaceMessage: vi.fn(async () => {}),
    respondBlocks: vi.fn(async () => {}),
    hasRenderedBlocks: () => false,
    respondInThread: vi.fn(async () => {}),
    setTyping: vi.fn(async () => {}),
    uploadFile: vi.fn(async () => {}),
    setWorking: vi.fn(async () => {}),
    placeholderTs: () => undefined,
  };
}

function fakeApi(fail?: string) {
  const calls: Array<[string, unknown]> = [];
  const ok = <T>(value: T) => ({ ok: true as const, value });
  const api = {
    setStatus: vi.fn(async (_c: string, _t: string, status: string) => {
      calls.push(["status", status]);
      return fail
        ? { ok: false as const, error: fail, errorClass: "capability" as const }
        : ok(undefined);
    }),
    startStream: vi.fn(async (input: { chunks: unknown[] }) => {
      calls.push(["start", input.chunks]);
      return ok("S1");
    }),
    append: vi.fn(async (_c: string, _ts: string, chunks: unknown[]) => {
      calls.push(["append", chunks]);
      return ok(undefined);
    }),
    stop: vi.fn(async (_c: string, _ts: string, input: unknown) => {
      calls.push(["stop", input]);
      return ok(undefined);
    }),
  };
  return { api: api as unknown as AgentApi, calls };
}

const options = (api: AgentApi) => ({
  api,
  channel: "D1",
  threadTs: "1.0",
  userId: "U1",
  post: vi.fn(async () => "P1"),
  logBotResponse: vi.fn(async () => {}),
  warn: () => {},
});

describe("createAgentContext", () => {
  it("streams steps and text, then closes the session", async () => {
    const { api, calls } = fakeApi();
    const ctx = createAgentContext(fakeLegacy(), options(api));
    await ctx.setTyping(true);
    await ctx.setWorking(true);
    await ctx.step?.({ id: "a", title: "Bash", status: "in_progress" });
    await ctx.step?.({ id: "a", title: "Bash", status: "complete" });
    ctx.streamText?.("Done ");
    ctx.streamText?.("Done here");
    await ctx.respond("Done here.");
    await ctx.setWorking(false);
    expect(calls).toEqual([
      ["status", "processing"],
      [
        "start",
        [
          {
            type: "task_update",
            id: "a",
            title: "Bash",
            status: "in_progress",
          },
        ],
      ],
      [
        "append",
        [{ type: "task_update", id: "a", title: "Bash", status: "complete" }],
      ],
      ["append", [{ type: "markdown_text", text: "Done here" }]],
      ["append", [{ type: "markdown_text", text: "." }]],
      ["stop", { chunks: undefined, sessionStatus: "active" }],
    ]);
    expect(ctx.placeholderTs()).toBe("S1");
  });

  it("attaches final blocks when the reply has an answer", async () => {
    const { api, calls } = fakeApi();
    const block = { type: "context_actions", elements: [] };
    const ctx = createAgentContext(fakeLegacy(), {
      ...options(api),
      finalBlocks: [block],
    });
    await ctx.setWorking(true);
    await ctx.respond("Hi.");
    await ctx.setWorking(false);
    expect(calls.at(-1)).toEqual([
      "stop",
      { blocks: [block], sessionStatus: "active" },
    ]);
  });

  it("suspends for an approval and resumes in a new message", async () => {
    const { api, calls } = fakeApi();
    let handle: AgentTurnHandle | undefined;
    const ctx = createAgentContext(fakeLegacy(), {
      ...options(api),
      register: (h) => {
        handle = h;
      },
    });
    await ctx.setWorking(true);
    await ctx.step?.({ id: "a", title: "Bash", status: "in_progress" });
    await handle?.suspend();
    await handle?.resume();
    await ctx.respond("Done.");
    await ctx.setWorking(false);
    expect(calls.map((c) => c[0])).toEqual([
      "status",
      "start",
      "stop",
      "status",
      "start",
      "stop",
    ]);
    expect(calls[2]).toEqual(["stop", { sessionStatus: "suspended" }]);
    expect(calls[3]).toEqual(["status", "processing"]);
    expect(handle).toBeUndefined();
  });

  it("falls back to the classic reply when agent APIs are unavailable", async () => {
    const { api } = fakeApi("missing_scope");
    const legacy = fakeLegacy();
    const ctx = createAgentContext(legacy, options(api));
    await ctx.setTyping(true);
    await ctx.respond("hi");
    expect(legacy.setTyping).toHaveBeenCalledWith(true);
    expect(legacy.respond).toHaveBeenCalledWith("hi", true);
  });
});
