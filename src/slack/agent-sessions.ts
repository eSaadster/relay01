import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AgentApi } from "./agent-api.js";

export const MAX_TITLE = 60;
export const STUCK_AFTER_MS = 60 * 60 * 1000;
const MAX_THREADS = 2000;

export interface AgentThread {
  title?: string;
  byUser?: boolean;
  refined?: boolean;
  pendingRename?: boolean;
  lastTurnAt: number;
  processingSince?: number;
}

export function quickTitle(prompt: string): string {
  const text = prompt
    .replace(/<@[A-Z0-9]+>/gi, "")
    .replace(/<([^|>]+)\|([^>]+)>/g, "$2")
    .replace(/[*_`~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "New conversation";
  if (text.length <= MAX_TITLE) return text;
  const cut = text.slice(0, MAX_TITLE - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > 20 ? cut.slice(0, space) : cut}…`;
}

export function cleanTitle(raw: string): string | undefined {
  const line = raw
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  const title = line
    .replace(/^title:\s*/i, "")
    .replace(/^["'“”]+|["'“”.]+$/g, "")
    .trim();
  return title ? title.slice(0, MAX_TITLE) : undefined;
}

export function titlePrompt(prompt: string, answer: string): string {
  return `Write a short title (3 to 6 words) for this conversation. Output only the title, no quotes.\n\nUser: ${prompt.slice(0, 1000)}\n\nAssistant: ${answer.slice(0, 1000)}`;
}

export interface AgentSessionsDeps {
  api: () => AgentApi | undefined;
  llm?: (prompt: string) => Promise<string>;
  warn: (message: string) => void;
}

export class AgentSessions {
  private threads: Record<string, AgentThread>;

  constructor(
    private file: string | null,
    private deps: AgentSessionsDeps,
  ) {
    this.threads =
      file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  get(channel: string, threadTs: string): AgentThread | undefined {
    return this.threads[`${channel}:${threadTs}`];
  }

  async turnStarted(channel: string, threadTs: string, prompt: string) {
    const key = `${channel}:${threadTs}`;
    const now = Date.now();
    const known = this.threads[key];
    const title = known?.title ?? quickTitle(prompt);
    const { pendingRename, ...rest } = known ?? {};
    this.put(key, { ...rest, title, lastTurnAt: now, processingSince: now });
    if (!known?.title || pendingRename)
      await this.rename(channel, threadTs, title);
  }

  async turnEnded(
    channel: string,
    threadTs: string,
    prompt?: string,
    answer?: string,
  ) {
    const key = `${channel}:${threadTs}`;
    const known = this.threads[key];
    if (!known) return;
    const { processingSince: _, ...rest } = known;
    this.put(key, { ...rest, lastTurnAt: Date.now() });
    if (
      known.byUser ||
      known.refined ||
      !this.deps.llm ||
      !prompt ||
      !answer?.trim()
    )
      return;
    this.put(key, { ...this.threads[key], refined: true });
    try {
      const title = cleanTitle(
        await this.deps.llm(titlePrompt(prompt, answer)),
      );
      if (!title || this.threads[key]?.byUser) return;
      this.put(key, { ...this.threads[key], title });
      await this.rename(channel, threadTs, title);
    } catch (err) {
      this.deps.warn(`Could not title ${key}: ${err}`);
    }
  }

  async named(channel: string, threadTs: string, title: string) {
    const clean = quickTitle(title);
    const res = await this.deps.api()?.rename(channel, threadTs, clean);
    this.put(`${channel}:${threadTs}`, {
      title: clean,
      refined: true,
      lastTurnAt: Date.now(),
      ...(res?.ok ? {} : { pendingRename: true }),
    });
  }

  userRenamed(channel: string, threadTs: string, title: string) {
    const key = `${channel}:${threadTs}`;
    const known = this.threads[key];
    this.put(key, {
      ...known,
      title,
      byUser: true,
      lastTurnAt: known?.lastTurnAt ?? Date.now(),
    });
  }

  stuck(now = Date.now(), afterMs = STUCK_AFTER_MS): string[] {
    return Object.entries(this.threads)
      .filter(
        ([, t]) => t.processingSince && now - t.processingSince >= afterMs,
      )
      .map(([key]) => key);
  }

  processing(): string[] {
    return Object.entries(this.threads)
      .filter(([, t]) => t.processingSince)
      .map(([key]) => key);
  }

  async release(keys: string[]) {
    const api = this.deps.api();
    for (const key of keys) {
      const at = key.indexOf(":");
      const channel = key.slice(0, at);
      const threadTs = key.slice(at + 1);
      const known = this.threads[key];
      if (known) {
        const { processingSince: _, ...rest } = known;
        this.put(key, rest);
      }
      const res = await api?.setStatus(channel, threadTs, "active");
      if (res && !res.ok)
        this.deps.warn(`Could not clear status of ${key}: ${res.error}`);
    }
  }

  private async rename(channel: string, threadTs: string, title: string) {
    const res = await this.deps.api()?.rename(channel, threadTs, title);
    if (res && !res.ok)
      this.deps.warn(`Could not title ${channel}:${threadTs}: ${res.error}`);
  }

  private put(key: string, thread: AgentThread) {
    this.threads[key] = thread;
    const keys = Object.keys(this.threads);
    if (keys.length > MAX_THREADS) {
      const oldest = keys
        .sort((a, b) => this.threads[a].lastTurnAt - this.threads[b].lastTurnAt)
        .slice(0, keys.length - MAX_THREADS);
      for (const k of oldest) delete this.threads[k];
    }
    if (!this.file) return;
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.threads), { mode: 0o600 });
    renameSync(temp, this.file);
  }
}
