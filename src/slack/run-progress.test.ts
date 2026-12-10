import { describe, expect, it, vi } from "vitest";
import {
  childToolLabel,
  MAX_SHOWN_STEPS,
  RunProgress,
  renderRunProgress,
  stepDetail,
} from "./run-progress.js";

describe("run progress", () => {
  it("labels child tools and summarizes their arguments", () => {
    expect(childToolLabel("tools.bash", (t) => `Using ${t}`)).toBe(
      "Running command",
    );
    expect(childToolLabel("web_search", (t) => `Using ${t}`)).toBe(
      "Using web_search",
    );
    expect(
      stepDetail({
        code: "import x from 'y';\n// Check working directory\nfoo()",
      }),
    ).toBe("Check working directory");
    expect(stepDetail({ query: "mars facts" })).toBe("mars facts");
    expect(stepDetail({ code: "foo()" })).toBe("");
  });

  it("shows the latest steps and marks unfinished ones when the run ends", () => {
    const steps = Array.from({ length: MAX_SHOWN_STEPS + 2 }, (_, i) => ({
      label: `s${i}`,
      state: "ok" as const,
    }));
    steps.push({ label: "last", state: "run" as never });
    const text = renderRunProgress({ runId: "r1", steps, outcome: "failed" });
    expect(text.split("\n")[0]).toBe(
      "*Background run `r1`* · ❌ failed · 14/15 steps",
    );
    expect(text).toContain("_…3 earlier steps_");
    expect(text).toContain("❌ last");
  });

  it("posts once, then updates the same message", async () => {
    const post = vi.fn(async () => "M1");
    const update = vi.fn(async () => {});
    const progress = new RunProgress(
      { post, update, label: (t) => t, warn: () => {} },
      0,
    );
    const run = { id: "r1", channel: "D1", threadTs: "1.0" };
    progress.step(run, { id: "a", tool: "execute", phase: "start" });
    await new Promise((r) => setTimeout(r, 5));
    progress.step(run, { id: "a", tool: "execute", phase: "end" });
    await progress.finish("r1", "completed");
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toEqual([
      "D1",
      "1.0",
      "*Background run `r1`* · ⚙️ running · 0/1 steps\n🔄 execute",
    ]);
    expect(update.mock.calls.at(-1)).toEqual([
      "D1",
      "M1",
      "*Background run `r1`* · ✅ finished · 1/1 steps\n✅ execute",
    ]);
  });
});
