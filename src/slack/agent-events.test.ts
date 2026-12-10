import { describe, expect, it } from "vitest";
import { eventTitle } from "../auto-reply/events/watcher.js";
import { classifyError } from "./agent-api.js";
import { parseAgentEvent } from "./agent-events.js";
import { parseAgentMode, usesAgentSurface } from "./agent-mode.js";
import { threadSeed } from "./durable-slack.js";
import { replyThreadFor } from "./slack.js";

describe("parseAgentEvent", () => {
  it("parses a captured agent_session_stopped payload", () => {
    expect(
      parseAgentEvent({
        type: "agent_session_stopped",
        channel: "D0CRH4MAADP",
        thread_ts: "1796928671.653779",
        user: "U08L4B53J2U",
        streaming_message_ts: ["1796928671.700000"],
      }),
    ).toEqual({
      kind: "session_stopped",
      channel: "D0CRH4MAADP",
      threadTs: "1796928671.653779",
      user: "U08L4B53J2U",
      streamingTs: ["1796928671.700000"],
    });
  });

  it("parses title changes and context entities", () => {
    expect(
      parseAgentEvent({
        type: "agent_session_title_changed",
        channel: "D1",
        thread_ts: "1.2",
        title: "New",
        previous_title: "Old",
      }),
    ).toMatchObject({
      kind: "title_changed",
      title: "New",
      previousTitle: "Old",
    });
    expect(
      parseAgentEvent({
        type: "app_context_changed",
        user: "U1",
        entities: [{ type: "channel", id: "C1" }, { bogus: true }],
      }),
    ).toMatchObject({
      kind: "context_changed",
      entities: [{ type: "channel", id: "C1" }],
    });
  });

  it("splits home opens by tab and ignores incomplete payloads", () => {
    expect(
      parseAgentEvent({ type: "app_home_opened", user: "U1", tab: "home" }),
    ).toEqual({ kind: "home_tab", user: "U1", channel: undefined });
    expect(
      parseAgentEvent({ type: "app_home_opened", user: "U1", tab: "about" }),
    ).toBeUndefined();
    expect(
      parseAgentEvent({ type: "agent_session_stopped", channel: "D1" }),
    ).toBeUndefined();
    expect(
      parseAgentEvent({
        type: "app_home_opened",
        user: "U1",
        channel: "D1",
        tab: "messages",
      }),
    ).toEqual({ kind: "home_opened", user: "U1", channel: "D1", entities: [] });
  });
});

describe("agent mode", () => {
  it("defaults to off and gates surfaces", () => {
    expect(parseAgentMode(undefined)).toBe("off");
    expect(parseAgentMode(" DM ")).toBe("dm");
    expect(usesAgentSurface("dm", "dm")).toBe(true);
    expect(usesAgentSurface("dm", "channel")).toBe(false);
    expect(usesAgentSurface("all", "channel")).toBe(true);
    expect(usesAgentSurface("off", "dm")).toBe(false);
  });

  it("threads every agent reply and keeps classic DMs top-level", () => {
    expect(replyThreadFor("dm", { ts: "1.0" }, true)).toBe("1.0");
    expect(replyThreadFor("dm", { ts: "2.0", thread_ts: "1.0" }, true)).toBe(
      "1.0",
    );
    expect(replyThreadFor("channel", { ts: "1.0" }, true)).toBe("1.0");
    expect(
      replyThreadFor("dm", { ts: "2.0", thread_ts: "1.0" }, false),
    ).toBeUndefined();
    expect(replyThreadFor("channel", { ts: "1.0" }, false)).toBeUndefined();
  });

  it("classifies Slack errors", () => {
    expect(classifyError("streaming_mode_mismatch")).toBe("capability");
    expect(classifyError("ratelimited")).toBe("transient");
    expect(classifyError("msg_too_long")).toBe("other");
  });
});

describe("proactive helpers", () => {
  it("titles events from their file name and seeds threads from relay's root", () => {
    expect(eventTitle("daily-revenue_check.json")).toBe("Daily revenue check");
    expect(threadSeed(undefined)).toBe("");
    expect(threadSeed(" Revenue fell 8% ")).toContain(
      "The user is replying to it:\nRevenue fell 8%",
    );
  });
});
