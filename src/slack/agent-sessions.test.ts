import { describe, expect, it, vi } from "vitest";
import type { AgentApi } from "./agent-api.js";
import { AgentSessions, cleanTitle, quickTitle } from "./agent-sessions.js";

describe("titles", () => {
  it("makes a quick title from the prompt", () => {
    expect(quickTitle("<@U1> what's *my* favourite colour?")).toBe(
      "what's my favourite colour?",
    );
    expect(quickTitle("   ")).toBe("New conversation");
    const long = quickTitle("word ".repeat(40));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("…")).toBe(true);
  });

  it("cleans model output into a title", () => {
    expect(cleanTitle('Title: "Favourite Colour Chat."\nextra')).toBe(
      "Favourite Colour Chat",
    );
    expect(cleanTitle("\n\n")).toBeUndefined();
  });
});

function fakeApi() {
  return {
    rename: vi.fn(async () => ({ ok: true, value: undefined })),
    setStatus: vi.fn(async () => ({ ok: true, value: undefined })),
  };
}

describe("AgentSessions", () => {
  it("names proactive sessions without refining them later", async () => {
    const api = fakeApi();
    api.rename.mockResolvedValueOnce({
      ok: false,
      error: "not_authorized",
    } as never);
    const llm = vi.fn(async () => "Other");
    const sessions = new AgentSessions(null, {
      api: () => api as unknown as AgentApi,
      llm,
      warn: () => {},
    });
    await sessions.named("D1", "3.0", "Daily revenue");
    await sessions.turnStarted("D1", "3.0", "why is it down?");
    await sessions.turnEnded("D1", "3.0", "why is it down?", "Because.");
    expect(api.rename.mock.calls).toEqual([
      ["D1", "3.0", "Daily revenue"],
      ["D1", "3.0", "Daily revenue"],
    ]);
    expect(llm).not.toHaveBeenCalled();
  });

  it("titles once, refines once, and never overrides a user title", async () => {
    const api = fakeApi();
    const llm = vi.fn(async () => "Colour Chat");
    const sessions = new AgentSessions(null, {
      api: () => api as unknown as AgentApi,
      llm,
      warn: () => {},
    });
    await sessions.turnStarted("D1", "1.0", "my favourite colour is teal");
    await sessions.turnEnded(
      "D1",
      "1.0",
      "my favourite colour is teal",
      "Noted!",
    );
    await sessions.turnStarted("D1", "1.0", "and blue?");
    await sessions.turnEnded("D1", "1.0", "and blue?", "Also noted.");
    expect(api.rename.mock.calls).toEqual([
      ["D1", "1.0", "my favourite colour is teal"],
      ["D1", "1.0", "Colour Chat"],
    ]);
    expect(llm).toHaveBeenCalledTimes(1);

    await sessions.turnStarted("D1", "2.0", "hello");
    sessions.userRenamed("D1", "2.0", "Mine");
    await sessions.turnEnded("D1", "2.0", "hello", "hi");
    expect(sessions.get("D1", "2.0")?.title).toBe("Mine");
    expect(llm).toHaveBeenCalledTimes(1);
  });

  it("finds and releases stuck sessions", async () => {
    const api = fakeApi();
    const sessions = new AgentSessions(null, {
      api: () => api as unknown as AgentApi,
      warn: () => {},
    });
    await sessions.turnStarted("D1", "1.0", "x");
    expect(sessions.stuck(Date.now(), 0)).toEqual(["D1:1.0"]);
    expect(sessions.stuck()).toEqual([]);
    await sessions.release(sessions.processing());
    expect(api.setStatus).toHaveBeenCalledWith("D1", "1.0", "active");
    expect(sessions.processing()).toEqual([]);
  });
});
