import { describe, expect, it, vi } from "vitest";

const runner = vi.hoisted(() => ({ release: () => {}, calls: 0 }));

vi.mock("./runner.js", () => ({
  executeClick: vi.fn(() => {
    runner.calls++;
    return new Promise((resolve) => {
      runner.release = () => resolve({ shouldAlert: false });
    });
  }),
}));
const ctx = vi.hoisted(() => ({ sessionName: "#s" }));
const click = vi.hoisted(() => ({ id: "c", intervalMinutes: 60 }));

vi.mock("./discovery.js", () => ({
  discoverClicks: vi.fn(async () => ({
    projectClicks: null,
    sessionClicks: [
      { sessionName: "#s", context: ctx, config: { clicks: [click] } },
    ],
  })),
}));

import { ClickScheduler } from "./scheduler.js";
import type {
  ClickConfig,
  ClickContext,
  ClickSchedulerConfig,
} from "./types.js";

describe("ClickScheduler", () => {
  it("does not start a second run of a click while one is in flight across a reload", async () => {
    const scheduler = new ClickScheduler();
    await scheduler.start({} as ClickSchedulerConfig);
    const run = (
      scheduler as unknown as {
        runClick: (c: ClickContext, k: ClickConfig) => Promise<void>;
      }
    ).runClick.bind(scheduler);

    const first = run(ctx as ClickContext, click as ClickConfig);
    await scheduler.reload();
    await run(ctx as ClickContext, click as ClickConfig);
    expect(runner.calls).toBe(1);

    runner.release();
    await first;
    scheduler.stop();
  });
});
