import { splitMediaFromOutput } from "../media/parse.js";
import type { AgentApi, AgentResult, StreamChunk } from "./agent-api.js";
import { renderStepChecklist, type Step } from "./checklist.js";
import type { CardMetadata } from "./live-card.js";
import type { SlackContext, StepUpdate } from "./slack.js";
import { splitSlackText } from "./split-message.js";

export const MAX_STREAM_CHARS = 11_000;
export const MAX_STREAM_MS = 9 * 60 * 1000;
const FLUSH_MS = 400;
const FLUSH_CHARS = 600;
const REFRESH_MS = 50 * 60 * 1000;
const MAX_TASK_TITLE = 120;

export interface AgentContextOptions {
  api: AgentApi;
  channel: string;
  threadTs: string;
  userId: string;
  post(input: {
    text: string;
    blocks?: unknown[];
    metadata?: CardMetadata;
  }): Promise<string | undefined>;
  logBotResponse(text: string, ts: string | undefined): Promise<void>;
  warn(message: string): void;
  finalBlocks?: unknown[];
  register?(handle: AgentTurnHandle | undefined): void;
  onTurnStart?(prompt: string): Promise<void>;
  onTurnEnd?(prompt: string, answer: string): Promise<void>;
}

export interface AgentTurnHandle {
  suspend(): Promise<void>;
  resume(): Promise<void>;
}

export function textDelta(
  shown: string,
  snapshot: string,
  fresh: boolean,
): { delta: string; restarted: boolean } {
  if (fresh || !snapshot.startsWith(shown))
    return { delta: snapshot, restarted: true };
  return { delta: snapshot.slice(shown.length), restarted: false };
}

export function finalRemainder(
  shownSnapshot: string,
  final: string,
  anyText: boolean,
): string {
  const target = final.trim();
  if (!anyText) return target;
  const shown = splitMediaFromOutput(shownSnapshot).text.trim();
  if (!shown) return `\n\n${target}`;
  if (shown.startsWith(target)) return "";
  if (target.startsWith(shown)) return target.slice(shown.length);
  return `\n\n${target}`;
}

export function needsRollover(
  chars: number,
  adding: number,
  startedAt: number,
  now: number,
): boolean {
  return chars + adding > MAX_STREAM_CHARS || now - startedAt > MAX_STREAM_MS;
}

const textOf = (chunks: StreamChunk[]) =>
  chunks.reduce(
    (n, c) => n + (c.type === "markdown_text" ? c.text.length : 0),
    0,
  );

export function createAgentContext(
  legacy: SlackContext,
  opts: AgentContextOptions,
): SlackContext {
  let running = false;
  let degraded = false;
  let statusSet = false;
  let streamTs: string | undefined;
  let firstTs: string | undefined;
  let streamStart = 0;
  let streamChars = 0;
  let shown = "";
  let fresh = false;
  let anyText = false;
  let pending = "";
  let flushTimer: NodeJS.Timeout | undefined;
  let refresher: NodeJS.Timeout | undefined;
  let rendered = false;
  let carryTasks = false;
  let answer = "";
  let queue: Promise<void> = Promise.resolve();
  const tasks = new Map<string, StepUpdate>();
  const steps: Step[] = [];

  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    queue = queue.then(fn).catch((err) => opts.warn(`agent reply: ${err}`));
    return queue;
  };

  const degrade = async (reason: string) => {
    if (degraded) return;
    degraded = true;
    opts.warn(`agent reply fell back to classic rendering: ${reason}`);
    await legacy.setTyping(true);
    await legacy.setWorking(true);
  };

  const check = async (res: AgentResult<unknown>, what: string) => {
    if (res.ok) return true;
    if (res.errorClass === "capability") await degrade(`${what}: ${res.error}`);
    else opts.warn(`agent reply ${what} failed: ${res.error}`);
    return false;
  };

  const setStatus = async (status: "processing" | "active" | "suspended") => {
    const res = await opts.api.setStatus(opts.channel, opts.threadTs, status);
    return check(res, `setStatus(${status})`);
  };

  const openTaskChunks = (): StreamChunk[] =>
    [...tasks.values()]
      .filter((t) => t.status === "in_progress")
      .map((t) => ({ type: "task_update", ...t }));

  const stopStream = async (input: Parameters<AgentApi["stop"]>[2] = {}) => {
    if (!streamTs) return true;
    const ts = streamTs;
    streamTs = undefined;
    return check(await opts.api.stop(opts.channel, ts, input), "stopStream");
  };

  const send = async (chunks: StreamChunk[]): Promise<void> => {
    if (degraded || !chunks.length) return;
    const adding = textOf(chunks);
    if (
      streamTs &&
      needsRollover(streamChars, adding, streamStart, Date.now())
    ) {
      const carried = openTaskChunks();
      await stopStream({ sessionStatus: "processing" });
      chunks = [...carried, ...chunks];
    }
    if (!streamTs && carryTasks) {
      carryTasks = false;
      chunks = [...openTaskChunks(), ...chunks];
    }
    if (!streamTs) {
      const res = await opts.api.startStream({
        channel: opts.channel,
        threadTs: opts.threadTs,
        userId: opts.userId,
        chunks,
        plan: chunks[0]?.type === "task_update",
      });
      if (!(await check(res, "startStream")) || !res.ok) return;
      streamTs = res.value;
      firstTs ??= res.value;
      streamStart = Date.now();
      streamChars = adding;
      statusSet = true;
      return;
    }
    const res = await opts.api.append(opts.channel, streamTs, chunks);
    if (res.ok) {
      streamChars += adding;
      return;
    }
    if (res.errorClass === "capability")
      return void (await degrade(`append: ${res.error}`));
    opts.warn(
      `agent reply append failed (${res.error}); starting a new message`,
    );
    await stopStream({ sessionStatus: "processing" });
    await send(chunks);
  };

  const sendText = async (text: string) => {
    for (const piece of splitSlackText(text)) {
      if (!piece) continue;
      anyText = true;
      await send([{ type: "markdown_text", text: piece }]);
    }
  };

  const flushNow = () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    const text = pending;
    pending = "";
    return text ? enqueue(() => sendText(text)) : queue;
  };

  const handle: AgentTurnHandle = {
    suspend: async () => {
      await flushNow();
      await enqueue(async () => {
        if (degraded) return;
        carryTasks = !!streamTs;
        const ok = streamTs
          ? await stopStream({ sessionStatus: "suspended" })
          : await setStatus("suspended");
        if (!ok) await setStatus("processing");
      });
    },
    resume: () =>
      enqueue(async () => {
        if (!degraded) await setStatus("processing");
      }),
  };

  const begin = async () => {
    if (running) return;
    running = true;
    opts.register?.(handle);
    refresher = setInterval(() => {
      if (!degraded)
        void enqueue(async () => void (await setStatus("processing")));
    }, REFRESH_MS);
    refresher.unref?.();
    await enqueue(async () => {
      if (!statusSet) statusSet = await setStatus("processing");
    });
    if (!degraded)
      void opts
        .onTurnStart?.(legacy.message.text)
        .catch((err) => opts.warn(`turn start: ${err}`));
  };

  const finish = async () => {
    clearInterval(refresher);
    await flushNow();
    await enqueue(async () => {
      if (degraded) return;
      const leftover: StreamChunk[] = openTaskChunks().map((t) => ({
        ...t,
        status: "error",
      }));
      if (streamTs)
        await stopStream({
          chunks: leftover.length ? leftover : undefined,
          blocks:
            answer && opts.finalBlocks?.length
              ? (opts.finalBlocks as never)
              : undefined,
          sessionStatus: "active",
        });
      else await setStatus("active");
    });
    running = false;
    opts.register?.(undefined);
    if (!degraded)
      void opts
        .onTurnEnd?.(legacy.message.text, answer)
        .catch((err) => opts.warn(`turn end: ${err}`));
  };

  return {
    ...legacy,
    respond: async (text, log = true) => {
      if (!running || degraded) return legacy.respond(text, log);
      await flushNow();
      answer = text;
      await enqueue(async () => {
        const rest = finalRemainder(shown, text, anyText);
        if (rest.trim()) await sendText(rest);
        if (degraded) return legacy.respond(text, log);
        if (log) await opts.logBotResponse(text, firstTs);
      });
    },
    replaceMessage: async (text) => {
      if (!running || degraded) return legacy.replaceMessage(text);
    },
    respondBlocks: async (blocks, text, metadata) => {
      if (!running || degraded)
        return legacy.respondBlocks(blocks, text, metadata);
      await flushNow();
      await enqueue(async () => {
        rendered = true;
        const attached =
          streamTs &&
          (await stopStream({
            blocks: blocks as never,
            metadata: metadata as never,
            sessionStatus: "processing",
          }));
        if (!attached) {
          const ts = await opts.post({ text, blocks, metadata });
          firstTs ??= ts;
        }
        await opts.logBotResponse(text, firstTs);
      });
    },
    hasRenderedBlocks: () => rendered || legacy.hasRenderedBlocks(),
    respondInThread: async (text) => {
      if (!running || degraded) return legacy.respondInThread(text);
      for (const chunk of splitSlackText(text))
        await opts.post({ text: chunk });
    },
    setTyping: async (on) => {
      if (!on) return;
      await begin();
      if (degraded) await legacy.setTyping(true);
    },
    setWorking: async (working) => {
      if (working) {
        await begin();
        if (degraded) await legacy.setWorking(true);
        return;
      }
      if (!running) return legacy.setWorking(false);
      await finish();
      if (degraded) await legacy.setWorking(false);
    },
    placeholderTs: () => firstTs ?? legacy.placeholderTs(),
    streamText: (snapshot) => {
      if (!running || degraded) return;
      const { delta, restarted } = textDelta(shown, snapshot, fresh);
      if (restarted) {
        fresh = false;
        if (anyText || pending) pending += "\n\n";
      }
      shown = snapshot;
      pending += delta;
      if (pending.length >= FLUSH_CHARS) void flushNow();
      else if (!flushTimer)
        flushTimer = setTimeout(() => void flushNow(), FLUSH_MS);
    },
    step: async (update) => {
      const title = update.title.slice(0, MAX_TASK_TITLE);
      const prior = [...steps]
        .reverse()
        .find((s) => s.label === title && s.state === "run");
      if (update.status === "in_progress")
        steps.push({ label: title, state: "run" });
      else if (prior) prior.state = update.status === "error" ? "err" : "ok";
      if (!running || degraded)
        return legacy.replaceMessage(renderStepChecklist(steps));
      if (update.status === "in_progress") fresh = true;
      tasks.set(update.id, { ...update, title });
      await flushNow();
      await enqueue(() =>
        send([
          { type: "task_update", id: update.id, title, status: update.status },
        ]),
      );
    },
  };
}
