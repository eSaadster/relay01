import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableHost, type SlackTarget } from "./durable.js";
import { Harvester, planWindow } from "./durable-harvest.js";
import {
  proposeGlobalFacts,
  readPendingFacts,
  readPendingUserFacts,
} from "./memory-store.js";
import type { SummarizeResult } from "./pi-agent-summarizer.js";

const home = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay01-harvest-home-"));
  process.env.HOME = dir;
  return dir;
});

const ctx = BACKGROUND_CONTEXT;
const hosts: DurableHost[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
  rmSync(join(home, "relay01"), { recursive: true, force: true });
});

const CHANNEL: SlackTarget = { channel: "C1", isDm: false, folder: "#general" };
const DM: SlackTarget = {
  channel: "D1",
  user: "U1",
  isDm: true,
  folder: "@saad",
};

async function session(target: SlackTarget, turns: number) {
  const stateDir = mkdtempSync(join(tmpdir(), "relay01-harvest-"));
  dirs.push(stateDir);
  const host = await DurableHost.open({
    getApiKey: async () => "k",
    stateDir,
    onUnexpectedClose: vi.fn(),
  });
  hosts.push(host);
  await host.resume();
  const { key, entry } = await host.ensureSession(target);
  const conversation = await host.harness.conversation(
    entry.conversationId,
    ctx,
  );
  if (!conversation) throw new Error("no conversation");
  const say = async (n: number) => {
    for (let i = 0; i < n; i++)
      await (
        await conversation.submit(
          {
            type: "write",
            entry: {
              kind: "slack.message",
              data: { n: i },
              model: [
                { role: "user", content: `turn ${i}`, timestamp: Date.now() },
              ],
            },
          },
          ctx,
        )
      ).wait(ctx);
  };
  await say(turns);
  return { host, key, say };
}

function result(promote: string[], promoteUser: string[]): SummarizeResult {
  return { summary: [], critical: [], promote, promoteUser, recentTurns: [] };
}

describe("planWindow", () => {
  it("splits a 400-message backlog into three windows", () => {
    let entries = Array.from({ length: 400 }, (_, i) => ({
      id: i + 1,
      messages: [{ role: "user", content: "x" } as Message],
    }));
    const sizes: number[] = [];
    while (entries.length) {
      const planned = planWindow(entries, 150);
      if (!planned) break;
      sizes.push(planned.messages.length);
      entries = entries.filter((e) => e.id > planned.window.to);
    }
    expect(sizes).toEqual([150, 150, 100]);
  });
});

describe("Harvester", () => {
  it("sends channel facts to global memory once, and advances the cursor", async () => {
    const { host, key } = await session(CHANNEL, 4);
    const summarize = vi.fn(async () =>
      result(["Deploys freeze on Fridays"], ["nope"]),
    );
    const harvester = new Harvester(host, { summarize });
    await harvester.run(key);
    await harvester.run(key);
    expect(summarize).toHaveBeenCalledOnce();
    expect(summarize.mock.calls[0][2]).toEqual({
      isDm: false,
      promoteGlobal: true,
    });
    const pending = await readPendingFacts();
    expect(pending.map((f) => f.text)).toEqual(["Deploys freeze on Fridays"]);
    expect(pending[0].id).toMatch(/:\d+-\d+:0$/);
    expect(await readPendingUserFacts("U1")).toEqual([]);
    await harvester.close();
  });

  it("keeps DM facts in the user's scope only", async () => {
    const { host, key } = await session(DM, 4);
    const summarize = vi.fn(async () =>
      result(["global?"], ["Prefers terse replies"]),
    );
    const harvester = new Harvester(host, { summarize });
    await harvester.run(key);
    expect(summarize.mock.calls[0][2]).toEqual({
      isDm: true,
      promoteGlobal: false,
    });
    expect(await readPendingFacts()).toEqual([]);
    expect((await readPendingUserFacts("U1")).map((f) => f.text)).toEqual([
      "Prefers terse replies",
    ]);
    await harvester.close();
  });

  it("retries a failed window with the same ids, then harvests what came after", async () => {
    const { host, key, say } = await session(CHANNEL, 3);
    const summarize = vi
      .fn()
      .mockRejectedValueOnce(new Error("model down"))
      .mockResolvedValue(result(["Fact"], []));
    const harvester = new Harvester(host, { summarize });
    await harvester.run(key);
    await say(2);
    await harvester.run(key);
    expect(summarize).toHaveBeenCalledTimes(3);
    expect(summarize.mock.calls[1][0]).toHaveLength(3);
    expect(summarize.mock.calls[2][0]).toHaveLength(2);
    const ids = (await readPendingFacts()).map((f) => f.id);
    expect(new Set(ids).size).toBe(2);
    await harvester.close();
  });
});

describe("proposeFacts", () => {
  it("skips a proposal whose id is already in the inbox", async () => {
    const fact = { id: "a", text: "t", sourceSession: "#x", timestamp: "now" };
    await proposeGlobalFacts([fact]);
    await proposeGlobalFacts([fact, { ...fact, id: undefined }]);
    expect(await readPendingFacts()).toHaveLength(2);
  });
});
