import { describe, expect, it } from "vitest";
import {
  AgentHome,
  buildSuggestedPrompts,
  DEFAULT_PROMPTS,
  PROMPTS_EVERY_MS,
  parsePrompts,
  readFeedbackSubmission,
} from "./agent-home.js";

describe("suggested prompts", () => {
  it("puts custom and click prompts first, dedupes and caps at 4", () => {
    const prompts = buildSuggestedPrompts({
      custom: parsePrompts([
        "Plan my day",
        { title: "Inbox", message: "Triage my inbox" },
      ]),
      clicks: [{ name: "Off", enabled: false }, { name: "Revenue" }],
    });
    expect(prompts.map((p) => p.title)).toEqual([
      "Plan my day",
      "Inbox",
      'Run "Revenue" now',
      DEFAULT_PROMPTS[0].title,
    ]);
    expect(prompts[1].message).toBe("Triage my inbox");
  });

  it("ignores malformed prompt files", () => {
    expect(parsePrompts({ prompts: [1, {}, { title: " " }] })).toEqual([]);
    expect(parsePrompts("nope")).toEqual([]);
  });
});

describe("AgentHome", () => {
  it("welcomes once and throttles prompts", () => {
    const home = new AgentHome(null);
    expect(home.opened("U1", 0)).toEqual({ welcome: true, prompts: true });
    expect(home.opened("U1", 1000)).toEqual({ welcome: false, prompts: false });
    expect(home.opened("U1", PROMPTS_EVERY_MS)).toEqual({
      welcome: false,
      prompts: true,
    });
  });
});

describe("feedback modal", () => {
  it("reads the submitted reason", () => {
    const sub = readFeedbackSubmission({
      private_metadata: JSON.stringify({ sessionName: "@a", text: "reply" }),
      state: { values: { detail: { text: { value: " wrong " } } } },
    });
    expect(sub).toEqual({ sessionName: "@a", text: "reply", detail: "wrong" });
    expect(readFeedbackSubmission({ private_metadata: "x" })).toBeUndefined();
  });
});
