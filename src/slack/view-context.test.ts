import { describe, expect, it } from "vitest";
import {
  type ConversationInfo,
  formatContextPrompt,
  normalizeEntities,
  VIEW_TTL_MS,
  ViewContexts,
} from "./view-context.js";

const entities = normalizeEntities([
  { type: "slack#/types/channel_id", value: "C1", team_id: "T1" },
  {
    type: "slack#/types/message_context",
    value: { channel_id: "C2", message_ts: "1.5" },
  },
  { type: "slack#/types/channel_id", value: "D9" },
  { type: "slack#/types/canvas_id", value: "F1" },
]);

const infos: Record<string, ConversationInfo> = {
  C1: { kind: "public", name: "general", botMember: true },
  C2: { kind: "private", name: "secret", botMember: false },
  D9: { kind: "im", botMember: false },
};

describe("view context", () => {
  it("normalizes Slack entity types", () => {
    expect(entities).toEqual([
      { kind: "channel", channel: "C1" },
      { kind: "message", channel: "C2", ts: "1.5" },
      { kind: "channel", channel: "D9" },
      { kind: "other", type: "canvas_id", ref: "F1" },
    ]);
  });

  it("expires stale views", () => {
    const views = new ViewContexts();
    views.set("U1", entities, 0);
    expect(views.get("U1", VIEW_TTL_MS)).toHaveLength(4);
    expect(views.get("U1", VIEW_TTL_MS + 1)).toEqual([]);
  });

  it("only reads content where relay is a member of a channel", async () => {
    const read: string[] = [];
    const { text, injected } = await formatContextPrompt(entities, {
      info: async (c) => infos[c],
      messages: async (e) => {
        read.push(e.channel);
        return [{ user: "U2", text: "ship it\ntoday" }];
      },
    });
    expect(read).toEqual(["C1"]);
    expect(text).toContain(
      "Public channel #general (<#C1>). Recent messages:\n  <@U2>: ship it today",
    );
    expect(text).toContain(
      "#secret (<#C2>) (ts 1.5). Content not shared: relay is not a member.",
    );
    expect(text).toContain("A direct message conversation. Content not shared");
    expect(text).not.toContain("D9");
    expect(injected).toEqual([
      "C1:1",
      "C2:pointer",
      "D9:pointer",
      "canvas_id:pointer",
    ]);
  });
});
