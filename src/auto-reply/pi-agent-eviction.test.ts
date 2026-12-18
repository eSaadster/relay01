import { describe, expect, it, vi } from "vitest";

const summary = vi.hoisted(() => ({ release: null as null | (() => void) }));

vi.mock("./pi-agent-summarizer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-agent-summarizer.js")>()),
  summarizeSession: vi.fn(
    () =>
      new Promise((resolve) => {
        summary.release = () =>
          resolve({ critical: [], promote: [], promoteUser: [] });
      }),
  ),
}));
vi.mock("./pi-agent-scratchpad.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-agent-scratchpad.js")>()),
  loadScratchpad: vi.fn(async () => null),
  saveScratchpad: vi.fn(async () => {}),
}));

import { PiAgentManager } from "./pi-agent.js";

type Instance = {
  agent: { state: { messages: unknown[] }; abort: () => void };
  lastActivity: number;
  messageCount: number;
};
interface Testable {
  agents: Map<string, Instance>;
  triggerSummarization: (session: string, instance: Instance) => Promise<void>;
}

const instance = (): Instance => ({
  agent: { state: { messages: [] }, abort: vi.fn() },
  lastActivity: 0,
  messageCount: 0,
});

describe("PiAgentManager summarization", () => {
  it("keeps the replacement agent when the old one's summary finishes after it was created", async () => {
    const manager = new PiAgentManager({}) as unknown as Testable;
    const old = instance();
    const fresh = instance();
    manager.agents.set("#s", old);

    const summarizing = manager.triggerSummarization("#s", old);
    manager.agents.set("#s", fresh);
    await vi.waitFor(() => expect(summary.release).not.toBeNull());
    summary.release?.();
    await summarizing;

    expect(manager.agents.get("#s")).toBe(fresh);
    expect(old.agent.abort).toHaveBeenCalled();
  });
});
