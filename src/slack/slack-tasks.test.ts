import { describe, expect, it } from "vitest";
import type { AutomationRow } from "../console/model.js";
import { HOME_RUN, homeTabView, readRunValue, runValue } from "./home-tab.js";
import {
  parseTaskFile,
  recordResult,
  recordRun,
  taskTitle,
} from "./slack-tasks.js";

describe("slack tasks", () => {
  it("counts runs per workflow and records the reply on the right thread", () => {
    let file = recordRun(
      { tasks: {} },
      {
        workflowId: "Wf1",
        prompt: "daily digest",
        channel: "D1",
        ts: "1.0",
        at: 10,
      },
    );
    file = recordRun(file, {
      workflowId: "Wf1",
      prompt: "daily digest",
      channel: "D1",
      ts: "2.0",
      at: 20,
    });
    expect(file.tasks.Wf1).toMatchObject({
      runs: 2,
      firstSeenMs: 10,
      lastRunMs: 20,
      lastThreadTs: "2.0",
      lastResult: null,
    });
    expect(recordResult(file, "D1", "1.0", "Replied")).toBeNull();
    const done = recordResult(file, "D1", "2.0", "Replied");
    expect(
      parseTaskFile(JSON.parse(JSON.stringify(done))).tasks.Wf1.lastResult,
    ).toBe("Replied");
    expect(taskTitle("  weekly\n report ")).toBe("🗓️ weekly report");
  });
});

describe("home tab", () => {
  const row = (over: Partial<AutomationRow>): AutomationRow => ({
    kind: "click",
    id: "c1",
    name: "Site check",
    session: "@sam",
    schedule: "every 1h",
    timezone: null,
    runs: 0,
    lastRunMs: null,
    lastResult: null,
    owner: "@sam",
    status: "On",
    enabled: true,
    model: null,
    instructions: "",
    hasReport: false,
    ...over,
  });

  it("gives relay schedules a Run now button and Slack tasks none", () => {
    const view = homeTabView(
      [row({}), row({ kind: "task", id: "Wf1", name: "Digest", runs: 3 })],
      0,
    );
    const buttons = view.blocks.filter(
      (b) =>
        (b.accessory as { action_id?: string } | undefined)?.action_id ===
        HOME_RUN,
    );
    expect(buttons).toHaveLength(1);
    expect(JSON.stringify(view.blocks)).toContain("3 runs");
    expect(readRunValue(runValue(row({})))).toEqual({
      kind: "click",
      session: "@sam",
      id: "c1",
    });
    expect(readRunValue(runValue(row({ kind: "task" })))).toBeNull();
  });
});
