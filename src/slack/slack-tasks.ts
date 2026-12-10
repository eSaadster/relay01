import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const TASKS_FILE = "slack-tasks.json";

export interface SlackTaskRecord {
  workflowId: string;
  prompt: string;
  firstSeenMs: number;
  lastRunMs: number;
  runs: number;
  lastResult: string | null;
  channel: string;
  lastThreadTs: string;
}

export interface SlackTaskFile {
  tasks: Record<string, SlackTaskRecord>;
}

export function taskRunText(text: string): string {
  return `${text}\n\n_(Sent by a scheduled task the user set up in Slack's Tasks tab. The user may not be watching: do the task and reply with the result, without asking questions first.)_`;
}

export function taskTitle(prompt: string): string {
  const line = prompt.replace(/\s+/g, " ").trim();
  return `🗓️ ${line.length > 60 ? `${line.slice(0, 59)}…` : line}`;
}

export function parseTaskFile(raw: unknown): SlackTaskFile {
  const tasks = (raw as { tasks?: unknown } | null)?.tasks;
  if (!tasks || typeof tasks !== "object") return { tasks: {} };
  const out: Record<string, SlackTaskRecord> = {};
  for (const [id, value] of Object.entries(tasks as Record<string, unknown>)) {
    const r = value as Partial<SlackTaskRecord> | null;
    if (!r || typeof r.prompt !== "string" || typeof r.lastRunMs !== "number")
      continue;
    out[id] = {
      workflowId: id,
      prompt: r.prompt,
      firstSeenMs:
        typeof r.firstSeenMs === "number" ? r.firstSeenMs : r.lastRunMs,
      lastRunMs: r.lastRunMs,
      runs: typeof r.runs === "number" ? r.runs : 1,
      lastResult: typeof r.lastResult === "string" ? r.lastResult : null,
      channel: typeof r.channel === "string" ? r.channel : "",
      lastThreadTs: typeof r.lastThreadTs === "string" ? r.lastThreadTs : "",
    };
  }
  return { tasks: out };
}

export function recordRun(
  file: SlackTaskFile,
  run: {
    workflowId: string;
    prompt: string;
    channel: string;
    ts: string;
    at: number;
  },
): SlackTaskFile {
  const prev = file.tasks[run.workflowId];
  return {
    tasks: {
      ...file.tasks,
      [run.workflowId]: {
        workflowId: run.workflowId,
        prompt: run.prompt,
        firstSeenMs: prev?.firstSeenMs ?? run.at,
        lastRunMs: run.at,
        runs: (prev?.runs ?? 0) + 1,
        lastResult: null,
        channel: run.channel,
        lastThreadTs: run.ts,
      },
    },
  };
}

export function recordResult(
  file: SlackTaskFile,
  channel: string,
  threadTs: string,
  result: string,
): SlackTaskFile | null {
  const hit = Object.values(file.tasks).find(
    (t) => t.channel === channel && t.lastThreadTs === threadTs,
  );
  if (!hit) return null;
  return {
    tasks: { ...file.tasks, [hit.workflowId]: { ...hit, lastResult: result } },
  };
}

export class SlackTasks {
  private writing: Promise<unknown> = Promise.resolve();
  private threads = new Map<string, string>();

  constructor(private readonly fileFor: (session: string) => string) {}

  async read(session: string): Promise<SlackTaskFile> {
    const text = await readFile(this.fileFor(session), "utf8").catch(() => "");
    try {
      return parseTaskFile(text ? JSON.parse(text) : null);
    } catch {
      return { tasks: {} };
    }
  }

  ran(
    session: string,
    run: {
      workflowId: string;
      prompt: string;
      channel: string;
      ts: string;
      at?: number;
    },
  ): Promise<void> {
    this.threads.set(`${run.channel}:${run.ts}`, session);
    return this.change(session, (f) =>
      recordRun(f, { ...run, at: run.at ?? Date.now() }),
    );
  }

  finished(channel: string, threadTs: string, result: string): Promise<void> {
    const key = `${channel}:${threadTs}`;
    const session = this.threads.get(key);
    if (!session) return Promise.resolve();
    this.threads.delete(key);
    return this.change(session, (f) =>
      recordResult(f, channel, threadTs, result),
    );
  }

  private change(
    session: string,
    fn: (f: SlackTaskFile) => SlackTaskFile | null,
  ): Promise<void> {
    const next = this.writing.then(async () => {
      const updated = fn(await this.read(session));
      if (!updated) return;
      const path = this.fileFor(session);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, JSON.stringify(updated, null, 2));
      await rename(`${path}.tmp`, path);
    });
    this.writing = next.catch(() => {});
    return next;
  }
}
