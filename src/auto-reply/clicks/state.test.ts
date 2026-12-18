import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveClickState } from "./state.js";
import type { ClickContext, ClickState } from "./types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const state = (clickId: string): ClickState => ({
  clickId,
  lastRunTime: 1,
  lastResult: "OK",
  lastSummary: clickId,
  consecutiveFailures: 0,
});

describe("saveClickState", () => {
  it("keeps every click's entry when clicks of one session save at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay01-clicks-"));
    dirs.push(dir);
    const ctx = { scratchpadPath: dir } as ClickContext;

    await Promise.all(
      ["a", "b", "c"].map((id) => saveClickState(ctx, state(id))),
    );

    const saved = JSON.parse(readFileSync(join(dir, ".state.json"), "utf8"));
    expect(Object.keys(saved).sort()).toEqual(["a", "b", "c"]);
  });
});
