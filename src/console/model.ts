import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTaskFile, TASKS_FILE } from "../slack/slack-tasks.js";

const DAY = 86_400_000;
const HOME = os.homedir();
const SLACK = path.join(HOME, "relay01", "slack");
const SCRATCH = path.join(HOME, "relay01", "scratchpad");
const MEMORY = path.join(HOME, "relay01", "memory");
const STATE = path.join(HOME, "relay01", "state");
const CONFIG = path.join(HOME, ".relay01", "relay01.json");

const BUILTIN_TOOLS = [
  "read_file",
  "write_file",
  "list_directory",
  "bash",
  "search",
  "web_search",
  "web_fetch",
  "get_current_time",
  "attach",
  "render_ui",
  "render_chart",
  "render_diagram",
  "generate_image",
  "edit_image",
  "mcp",
  "agent_run",
  "agent_status",
  "agent_answer",
  "agent_steer",
  "agent_stop",
  "canvas_create",
  "canvas_edit",
  "canvas_sections_lookup",
  "send_message",
];

const PUBLIC_ENV = new Set([
  "PI_AGENT_MODEL",
  "PI_THINKING_LEVEL",
  "PI_TIMEOUT_MS",
  "USE_DURABLE",
  "USE_MEMORY_TOOLS",
  "SKIP_CONTEXT_WARMUP",
]);

export interface Stat {
  value: number;
  delta: number | null;
}

export interface SeriesPoint {
  date: string;
  messages: number;
  tasks: number;
  tools: number;
}

export interface AutomationRow {
  kind: "click" | "event" | "task";
  id: string;
  name: string;
  session: string;
  schedule: string;
  timezone: string | null;
  runs: number;
  lastRunMs: number | null;
  lastResult: string | null;
  owner: string;
  status: "On" | "Off" | "Error" | "Scheduled";
  enabled: boolean;
  model: string | null;
  instructions: string;
  hasReport: boolean;
}

export interface Attention {
  session: string;
  reason: string;
  target: string | null;
}

export interface PersonRow {
  session: string;
  kind: "person" | "channel";
  channelKind: "channel" | "group" | "unresolved" | null;
  userId: string | null;
  role: "Admin" | "User";
  messages: number;
  skills: string[];
  connections: string[];
  hasSystem: boolean;
  systemExcerpt: string | null;
  scratchpadExcerpt: string | null;
  model: string | null;
  durable: boolean;
  lastMessage: string | null;
  clicks: number;
  agents: {
    total: number;
    completed: number;
    failed: number;
    timeout: number;
    stopped: number;
  };
}

export interface ToolRow {
  tool: string;
  session: string;
  status: string;
  startedAt: number;
}

export interface ModelUse {
  model: string;
  session: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  cost: number;
}

export interface ConsoleData {
  shell: { workspace: string; account: string; slackUrl: string | null };
  status: {
    uptime: number;
    scheduled: number;
    events: number;
    memoryMb: number;
  } | null;
  overview: {
    peopleMessaged: number;
    people: number;
    automationsOn: number;
    stats: { messages: Stat; automations: Stat; toolCalls: Stat; skills: Stat };
    series: SeriesPoint[];
    mostMessages: { name: string; count: number; userId: string | null }[];
    topSkills: { name: string; installed: number }[];
    globalSkillCount: number;
  };
  connections: {
    servers: {
      name: string;
      scope: "global" | "session";
      sessions: string[];
    }[];
    builtins: string[];
    digitalOceanSessions: string[];
  };
  skills: {
    global: { name: string; title: string }[];
    sessions: { session: string; name: string; title: string }[];
  };
  automations: AutomationRow[];
  attention: Attention[];
  people: PersonRow[];
  usage: {
    series: SeriesPoint[];
    tools: ToolRow[];
    models: ModelUse[];
    durableSessions: string[];
  };
  settings: {
    chatModel: string | null;
    thinking: string | null;
    timeoutMs: string | null;
    memoryTools: string | null;
    agentModel: string | null;
    approvals: { rules: string[]; timeoutSeconds: number } | null;
    globalMemory: boolean;
  };
}

interface LogRow {
  date: string;
  userName: string;
  isBot: boolean;
  channelId: string;
}

interface AgentHit {
  session: string;
  status: string;
  startedMs: number | null;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readJson(file: string): unknown {
  const text = readText(file);
  if (text == null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function excerpt(text: string | null, max = 500): string | null {
  if (!text) return null;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function heading(markdown: string, fallback: string): string {
  for (const line of markdown.split("\n")) {
    const match = /^#\s+(.+)/.exec(line.trim());
    if (match?.[1]) return match[1].trim();
  }
  return fallback;
}

function envMap(file: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = readText(file);
  if (!text) return out;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eq = trimmed.indexOf("=");
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key) out.set(key, value);
  }
  return out;
}

function flagOn(map: Map<string, string>, key: string): boolean {
  const value = map.get(key);
  if (value == null || value === "") return false;
  return value !== "0" && value.toLowerCase() !== "false";
}

function publicEnv(map: Map<string, string>, key: string): string | null {
  if (!map.has(key)) return null;
  if (!PUBLIC_ENV.has(key)) return null;
  return map.get(key) ?? null;
}

function mcpNames(file: string): string[] {
  const parsed = record(readJson(file));
  const servers = parsed ? record(parsed.mcpServers) : null;
  return servers ? Object.keys(servers).sort() : [];
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function lastDays(n: number): string[] {
  const out: string[] = [];
  const today = new Date();
  const start = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
  );
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(start - i * DAY));
  return out;
}

function intervalLabel(minutes: number): string {
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? "Every day" : `Every ${days} days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  return `Every ${minutes} min`;
}

function unresolved(name: string): boolean {
  return (
    name === "@unknown" ||
    name === "@user" ||
    /^[#@][CD][A-Z0-9]{6,}$/.test(name)
  );
}

function channelKind(name: string): PersonRow["channelKind"] {
  if (name.startsWith("@")) return null;
  if (unresolved(name)) return "unresolved";
  if (name.startsWith("#mpdm")) return "group";
  return "channel";
}

function delta(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

function skillTitle(dir: string, name: string): string | null {
  const file = path.join(dir, "SKILL.md");
  const text = readText(file);
  if (text == null) return null;
  return heading(text, name);
}

function listSkillDirs(dir: string): { name: string; title: string }[] {
  if (!fs.existsSync(dir)) return [];
  const out: { name: string; title: string }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!/^[\w.-]+$/.test(entry.name)) continue;
    const title = skillTitle(path.join(dir, entry.name), entry.name);
    if (title) out.push({ name: entry.name, title });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

interface ClickState {
  lastRunTime: number | null;
  lastResult: string | null;
  consecutiveFailures: number;
}

function clickStates(sessionDir: string): Map<string, ClickState> {
  const file = path.join(sessionDir, "scratchpad", "clicks", ".state.json");
  const parsed = record(readJson(file));
  const out = new Map<string, ClickState>();
  if (!parsed) return out;
  for (const [id, value] of Object.entries(parsed)) {
    const row = record(value);
    if (!row) continue;
    out.set(id, {
      lastRunTime: num(row.lastRunTime),
      lastResult: str(row.lastResult),
      consecutiveFailures: num(row.consecutiveFailures) ?? 0,
    });
  }
  return out;
}

function loadLogs(): { rows: LogRow[]; biggestChannel: string | null } {
  const rows: LogRow[] = [];
  let biggestChannel: string | null = null;
  let biggest = 0;
  if (!fs.existsSync(SCRATCH)) return { rows, biggestChannel };
  for (const entry of fs.readdirSync(SCRATCH, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(SCRATCH, entry.name, "log.jsonl");
    const text = readText(file);
    if (!text) continue;
    let humans = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = record(JSON.parse(line) as unknown);
        if (!parsed) continue;
        const date = str(parsed.date);
        if (!date) continue;
        const isBot = parsed.isBot === true;
        if (!isBot) humans += 1;
        rows.push({
          date,
          userName:
            str(parsed.userName) ?? str(parsed.displayName) ?? "unknown",
          isBot,
          channelId: entry.name,
        });
      } catch {
        // skip a bad line
      }
    }
    if (entry.name.startsWith("C") && humans > biggest) {
      biggest = humans;
      biggestChannel = entry.name;
    }
  }
  return { rows, biggestChannel };
}

function loadAgents(): AgentHit[] {
  const hits: AgentHit[] = [];
  if (!fs.existsSync(SLACK)) return hits;
  for (const session of fs.readdirSync(SLACK, { withFileTypes: true })) {
    if (!session.isDirectory() || session.name === "skills") continue;
    for (const bucket of ["archive", "runs"]) {
      const dir = path.join(SLACK, session.name, "agents", bucket);
      if (!fs.existsSync(dir)) continue;
      for (const run of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!run.isDirectory()) continue;
        const parsed = record(
          readJson(path.join(dir, run.name, "status.json")),
        );
        if (!parsed) continue;
        const started = str(parsed.started);
        const startedMs = started ? Date.parse(started) : null;
        hits.push({
          session: session.name,
          status: str(parsed.status) ?? "unknown",
          startedMs:
            startedMs != null && !Number.isNaN(startedMs) ? startedMs : null,
        });
      }
    }
  }
  return hits;
}

function sessionNames(): string[] {
  if (!fs.existsSync(SLACK)) return [];
  return fs
    .readdirSync(SLACK, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "skills")
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

interface DurableLink {
  folder: string;
  conversationId: number;
  channelId: string;
}

function durableLinks(): DurableLink[] {
  const parsed = record(readJson(path.join(STATE, "durable-sessions.json")));
  if (!parsed) return [];
  const links: DurableLink[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    const row = record(value);
    if (!row) continue;
    const folder = str(row.folder);
    const conversationId = num(row.conversationId);
    if (!folder || conversationId == null) continue;
    links.push({ folder, conversationId, channelId: key.split(":")[0] ?? key });
  }
  return links;
}

function sqlite(query: string): Promise<Record<string, unknown>[]> {
  const db = path.join(STATE, "durable.sqlite");
  if (!fs.existsSync(db)) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      "sqlite3",
      ["-readonly", "-json", db, query],
      { encoding: "utf8", timeout: 8000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve([]);
          return;
        }
        try {
          const parsed: unknown = JSON.parse(stdout);
          if (!Array.isArray(parsed)) {
            resolve([]);
            return;
          }
          resolve(
            parsed.filter(
              (row): row is Record<string, unknown> =>
                !!row && typeof row === "object" && !Array.isArray(row),
            ),
          );
        } catch {
          resolve([]);
        }
      },
    );
  });
}

async function bridgeStatus(): Promise<ConsoleData["status"]> {
  const port = Number(process.env.DASHBOARD_BRIDGE_PORT) || 3456;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/status`);
    if (!response.ok) return null;
    const body = record(await response.json());
    if (!body) return null;
    const clicks = record(body.clickScheduler);
    const events = record(body.eventsWatcher);
    const memory = record(body.memory);
    const scheduled = Array.isArray(clicks?.status)
      ? clicks.status.length
      : (num(clicks?.scheduled) ?? 0);
    const active = Array.isArray(events?.status)
      ? events.status.length
      : (num(events?.active) ?? 0);
    const rss = num(memory?.rss) ?? 0;
    return {
      uptime: num(body.uptime) ?? 0,
      scheduled,
      events: active,
      memoryMb: Math.round(rss / (1024 * 1024)),
    };
  } catch {
    return null;
  }
}

async function loadTools(
  links: DurableLink[],
): Promise<{ tools: ToolRow[]; models: ModelUse[] }> {
  const byConversation = new Map(
    links.map((link) => [link.conversationId, link.folder]),
  );
  const taskRows = await sqlite(
    `SELECT json_extract(t.record, '$.startedAt') AS startedAt,
            json_extract(t.record, '$.conversationId') AS conversationId,
            json_extract(t.record, '$.state.outcome.status') AS outcome,
            (SELECT json_extract(e.record, '$.model[0].toolName')
               FROM entries e
              WHERE json_extract(e.record, '$.model[0].toolCallId') = json_extract(t.record, '$.input.callId')
              LIMIT 1) AS tool
       FROM tasks t
      WHERE json_extract(t.record, '$.kind') = 'pi.tool'
      ORDER BY startedAt DESC
      LIMIT 80`,
  );
  const tools: ToolRow[] = [];
  for (const row of taskRows) {
    const startedAt = num(row.startedAt);
    if (startedAt == null) continue;
    const conversationId = num(row.conversationId);
    tools.push({
      tool: str(row.tool) ?? "tool",
      session:
        (conversationId != null && byConversation.get(conversationId)) ||
        "durable",
      status:
        str(row.outcome) === "completed"
          ? "Completed"
          : (str(row.outcome) ?? "Done"),
      startedAt,
    });
  }

  const usageRows = await sqlite(
    `SELECT d.owner_id AS owner, r.content AS content
       FROM documents d
       JOIN document_revisions r ON r.document_id = d.id
      WHERE d.kind LIKE '%pi.usage%'
        AND r.seq = (SELECT MAX(seq) FROM document_revisions WHERE document_id = d.id)`,
  );
  const models: ModelUse[] = [];
  for (const row of usageRows) {
    const owner = num(row.owner);
    const session = (owner != null && byConversation.get(owner)) || "durable";
    let content: unknown = null;
    try {
      content = JSON.parse(String(row.content ?? ""));
    } catch {
      content = null;
    }
    const modelsObj = record(record(content)?.models);
    if (!modelsObj) continue;
    for (const [model, raw] of Object.entries(modelsObj)) {
      const body = record(raw);
      if (!body) continue;
      models.push({
        model,
        session,
        input: num(body.input) ?? 0,
        output: num(body.output) ?? 0,
        cacheRead: num(body.cacheRead) ?? 0,
        cacheWrite: num(body.cacheWrite) ?? 0,
        reasoning: num(body.reasoning) ?? 0,
        totalTokens: num(body.totalTokens) ?? 0,
        cost: num(body.cost) ?? 0,
      });
    }
  }
  return { tools, models };
}

function slackTasks(dir: string): AutomationRow[] {
  const file = parseTaskFile(readJson(path.join(dir, TASKS_FILE)));
  const owner = path.basename(dir);
  return Object.values(file.tasks).map((task) => ({
    kind: "task",
    id: task.workflowId,
    name: task.prompt.split("\n")[0].slice(0, 80) || task.workflowId,
    session: owner,
    schedule: "Set in Slack's Tasks tab",
    timezone: null,
    runs: task.runs,
    lastRunMs: task.lastRunMs,
    lastResult: task.lastResult,
    owner,
    status: task.lastResult === "Error" ? "Error" : "On",
    enabled: true,
    model: null,
    instructions: task.prompt,
    hasReport: false,
  }));
}

export function sessionAutomations(name: string): {
  rows: AutomationRow[];
  attention: Attention[];
  clicks: number;
  enabled: boolean;
} {
  const dir = path.join(SLACK, name);
  const automations: AutomationRow[] = [];
  const attention: Attention[] = [];
  const clicksFile = path.join(dir, "clicks.json");
  const clicksParsed = record(readJson(clicksFile));
  const states = clickStates(dir);
  const clicks = Array.isArray(clicksParsed?.clicks) ? clicksParsed.clicks : [];
  let sessionClicks = 0;
  let sessionEnabled = false;

  for (const raw of clicks) {
    const click = record(raw);
    if (!click) continue;
    const id = str(click.id);
    if (!id) continue;
    sessionClicks += 1;
    const enabled = click.enabled !== false;
    if (enabled) sessionEnabled = true;
    const state = states.get(id);
    const failed =
      (state?.consecutiveFailures ?? 0) > 0 || state?.lastResult === "ERROR";
    const status: AutomationRow["status"] = !enabled
      ? "Off"
      : failed
        ? "Error"
        : "On";
    const minutes = num(click.intervalMinutes);
    const cron = str(click.cron);
    automations.push({
      kind: "click",
      id,
      name: str(click.name) ?? id,
      session: name,
      schedule:
        cron ?? (minutes != null ? intervalLabel(minutes) : "Unscheduled"),
      timezone: str(click.timezone),
      runs: state?.lastRunTime ? 1 : 0,
      lastRunMs: state?.lastRunTime ?? null,
      lastResult: state?.lastResult ?? null,
      owner: name,
      status,
      enabled,
      model: str(click.model),
      instructions: str(click.instructions) ?? "",
      hasReport: fs.existsSync(
        path.join(dir, "scratchpad", "clicks", `${id}.md`),
      ),
    });
    if (failed) {
      attention.push({
        session: name,
        reason: `${str(click.name) ?? id} last result ${state?.lastResult ?? "ERROR"}`,
        target: id,
      });
    }
  }

  const eventsDir = path.join(dir, "events");
  if (fs.existsSync(eventsDir)) {
    for (const file of fs.readdirSync(eventsDir)) {
      if (!file.endsWith(".json")) continue;
      const full = path.join(eventsDir, file);
      const text = readText(full);
      let parsed: Record<string, unknown> | null = null;
      if (text) {
        try {
          parsed = record(JSON.parse(text) as unknown);
        } catch {
          parsed = null;
        }
      }
      if (!parsed || !str(parsed.type)) {
        attention.push({
          session: name,
          reason: `${file} does not parse`,
          target: file,
        });
        continue;
      }
      const type = str(parsed.type);
      const cron = str(parsed.cron);
      const when = str(parsed.datetime);
      let schedule = "Immediate";
      let status: AutomationRow["status"] = "On";
      if (type === "periodic") schedule = cron ?? "Periodic";
      if (type === "one-shot") {
        schedule = when ? `One-time ${when}` : "One-time";
        status = "Scheduled";
      }
      if (type === "immediate") status = "Scheduled";
      automations.push({
        kind: "event",
        id: file,
        name: file.replace(/\.json$/, ""),
        session: name,
        schedule,
        timezone: str(parsed.timezone),
        runs: 0,
        lastRunMs: null,
        lastResult: null,
        owner: name,
        status,
        enabled: type === "periodic",
        model: null,
        instructions: str(parsed.text) ?? "",
        hasReport: false,
      });
    }
  }

  for (const task of slackTasks(dir)) {
    automations.push(task);
    sessionEnabled = true;
  }
  return {
    rows: automations,
    attention,
    clicks: sessionClicks,
    enabled: sessionEnabled,
  };
}

export async function buildModel(): Promise<ConsoleData> {
  const names = sessionNames();
  const identities = new Map<string, string>();
  const usersDir = path.join(MEMORY, "users");
  if (fs.existsSync(usersDir)) {
    for (const id of fs.readdirSync(usersDir)) {
      const parsed = record(readJson(path.join(usersDir, id, "identity.json")));
      const userNames = parsed?.userNames;
      if (!Array.isArray(userNames)) continue;
      for (const name of userNames) {
        if (typeof name === "string") identities.set(name, id);
      }
    }
  }

  const { rows: logs, biggestChannel } = loadLogs();
  const agents = loadAgents();
  const links = durableLinks();
  const folderToChannel = new Map(
    links.map((link) => [link.folder, link.channelId]),
  );
  const now = Date.now();
  const start30 = now - 30 * DAY;
  const startPrev = now - 60 * DAY;
  const start90 = now - 90 * DAY;

  const inWindow = (iso: string, from: number, to: number) => {
    const ms = Date.parse(iso);
    return !Number.isNaN(ms) && ms >= from && ms < to;
  };

  const human = logs.filter((row) => !row.isBot);
  const messages30 = human.filter((row) =>
    inWindow(row.date, start30, now),
  ).length;
  const messagesPrev = human.filter((row) =>
    inWindow(row.date, startPrev, start30),
  ).length;
  const people30 = new Set(
    human
      .filter((row) => inWindow(row.date, start30, now))
      .map((row) => row.userName),
  );

  const messageCounts = new Map<string, number>();
  for (const row of human) {
    if (!inWindow(row.date, start30, now)) continue;
    messageCounts.set(row.userName, (messageCounts.get(row.userName) ?? 0) + 1);
  }

  const lastByChannel = new Map<string, string>();
  for (const row of logs) {
    const prev = lastByChannel.get(row.channelId);
    if (!prev || row.date > prev) lastByChannel.set(row.channelId, row.date);
  }

  const automations: AutomationRow[] = [];
  const attention: Attention[] = [];
  const people: PersonRow[] = [];
  const sessionSkills: { session: string; name: string; title: string }[] = [];
  const installCount = new Map<string, number>();
  const serverSessions = new Map<string, Set<string>>();
  const digitalOceanSessions: string[] = [];
  const workspaceEnv = envMap(path.join(SLACK, ".env"));

  for (const name of mcpNames(path.join(SLACK, "mcporter.json"))) {
    const set = serverSessions.get(name) ?? new Set<string>();
    set.add("global");
    serverSessions.set(name, set);
  }

  let automationsOn = 0;

  for (const name of names) {
    const dir = path.join(SLACK, name);
    const own = sessionAutomations(name);
    automations.push(...own.rows);
    attention.push(...own.attention);
    const sessionClicks = own.clicks;
    if (own.enabled) automationsOn += 1;

    const skills = listSkillDirs(path.join(dir, "skills"));
    for (const skill of skills) {
      sessionSkills.push({
        session: name,
        name: skill.name,
        title: skill.title,
      });
      installCount.set(skill.name, (installCount.get(skill.name) ?? 0) + 1);
    }

    const sessionEnv = envMap(path.join(dir, ".env"));
    if (
      sessionEnv.has("DIGITALOCEAN_API_KEY") ||
      sessionEnv.has("DO_API_KEY")
    ) {
      digitalOceanSessions.push(name);
    }
    for (const server of mcpNames(path.join(dir, "mcporter.json"))) {
      const set = serverSessions.get(server) ?? new Set<string>();
      set.add(name);
      serverSessions.set(server, set);
    }

    const sessionAgents = agents.filter((hit) => hit.session === name);
    const failed = sessionAgents.filter(
      (hit) => hit.status === "failed",
    ).length;
    const timedOut = sessionAgents.filter(
      (hit) => hit.status === "timeout",
    ).length;
    if (failed + timedOut > 0) {
      attention.push({
        session: name,
        reason: `${failed + timedOut} agent runs failed or timed out`,
        target: null,
      });
    }
    if (unresolved(name)) {
      attention.push({
        session: name,
        reason: "Session name was never resolved",
        target: null,
      });
    }

    const handle = name.startsWith("@") ? name.slice(1) : name;
    const channelId = folderToChannel.get(name) ?? null;
    people.push({
      session: name,
      kind: name.startsWith("@") ? "person" : "channel",
      channelKind: channelKind(name),
      userId: identities.get(handle) ?? null,
      role: name === "@saad" ? "Admin" : "User",
      messages: messageCounts.get(handle) ?? 0,
      skills: skills.map((skill) => skill.name),
      connections: mcpNames(path.join(dir, "mcporter.json")),
      hasSystem: fs.existsSync(path.join(dir, "SYSTEM.md")),
      systemExcerpt: excerpt(readText(path.join(dir, "SYSTEM.md")), 400),
      scratchpadExcerpt: excerpt(
        readText(path.join(dir, "scratchpad", "session.md")),
        500,
      ),
      model: publicEnv(sessionEnv, "PI_AGENT_MODEL"),
      durable: flagOn(sessionEnv, "USE_DURABLE"),
      lastMessage: channelId ? (lastByChannel.get(channelId) ?? null) : null,
      clicks: sessionClicks,
      agents: {
        total: sessionAgents.length,
        completed: sessionAgents.filter((hit) => hit.status === "completed")
          .length,
        failed,
        timeout: timedOut,
        stopped: sessionAgents.filter((hit) => hit.status === "stopped").length,
      },
    });
  }

  const globalSkills = listSkillDirs(path.join(SLACK, "skills"));
  const days = lastDays(90);
  const messageBuckets = new Map(days.map((day) => [day, 0]));
  const taskBuckets = new Map(days.map((day) => [day, 0]));
  const toolBuckets = new Map(days.map((day) => [day, 0]));

  for (const row of human) {
    const ms = Date.parse(row.date);
    if (Number.isNaN(ms) || ms < start90) continue;
    const key = dayKey(ms);
    if (messageBuckets.has(key))
      messageBuckets.set(key, (messageBuckets.get(key) ?? 0) + 1);
  }
  for (const hit of agents) {
    if (hit.startedMs == null || hit.startedMs < start90) continue;
    const key = dayKey(hit.startedMs);
    if (taskBuckets.has(key))
      taskBuckets.set(key, (taskBuckets.get(key) ?? 0) + 1);
  }
  for (const row of automations) {
    if (row.lastRunMs == null || row.lastRunMs < start90) continue;
    const key = dayKey(row.lastRunMs);
    if (taskBuckets.has(key))
      taskBuckets.set(key, (taskBuckets.get(key) ?? 0) + 1);
  }

  const { tools, models } = await loadTools(links);
  let tools30 = 0;
  let toolsPrev = 0;
  for (const tool of tools) {
    const key = dayKey(tool.startedAt);
    if (tool.startedAt >= start90 && toolBuckets.has(key)) {
      toolBuckets.set(key, (toolBuckets.get(key) ?? 0) + 1);
    }
    if (tool.startedAt >= start30) tools30 += 1;
    else if (tool.startedAt >= startPrev) toolsPrev += 1;
  }

  const series: SeriesPoint[] = days.map((date) => ({
    date,
    messages: messageBuckets.get(date) ?? 0,
    tasks: taskBuckets.get(date) ?? 0,
    tools: toolBuckets.get(date) ?? 0,
  }));

  const mostMessages = [...messageCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => ({
      name,
      count,
      userId: identities.get(name) ?? null,
    }));

  const topSkills = [...installCount.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([name, installed]) => ({ name, installed }));

  const approvalsRaw = record(readJson(path.join(SLACK, "approvals.json")));
  const rules = Array.isArray(approvalsRaw?.rules)
    ? approvalsRaw.rules.filter(
        (rule): rule is string => typeof rule === "string",
      )
    : [];
  const config = record(readJson(CONFIG));
  const agentsConfig = record(config?.agents);

  const servers = [...serverSessions.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, sessions]) => ({
      name,
      scope: sessions.has("global")
        ? ("global" as const)
        : ("session" as const),
      sessions: [...sessions].filter((session) => session !== "global").sort(),
    }));

  automations.sort(
    (a, b) => a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name),
  );
  people.sort((a, b) => a.session.localeCompare(b.session));

  return {
    shell: {
      workspace: "relay01",
      account: "@saad",
      slackUrl: biggestChannel
        ? `https://slack.com/archives/${biggestChannel}`
        : null,
    },
    status: await bridgeStatus(),
    overview: {
      peopleMessaged: people30.size,
      people: names.filter((name) => name.startsWith("@")).length,
      automationsOn,
      stats: {
        messages: { value: messages30, delta: delta(messages30, messagesPrev) },
        automations: {
          value: automations.filter((row) => row.enabled).length,
          delta: null,
        },
        toolCalls: { value: tools30, delta: delta(tools30, toolsPrev) },
        skills: {
          value: globalSkills.length + sessionSkills.length,
          delta: null,
        },
      },
      series,
      mostMessages,
      topSkills,
      globalSkillCount: globalSkills.length,
    },
    connections: { servers, builtins: BUILTIN_TOOLS, digitalOceanSessions },
    skills: { global: globalSkills, sessions: sessionSkills },
    automations,
    attention,
    people,
    usage: {
      series,
      tools,
      models,
      durableSessions: links.map((link) => link.folder),
    },
    settings: {
      chatModel: publicEnv(workspaceEnv, "PI_AGENT_MODEL"),
      thinking: publicEnv(workspaceEnv, "PI_THINKING_LEVEL"),
      timeoutMs: publicEnv(workspaceEnv, "PI_TIMEOUT_MS"),
      memoryTools: publicEnv(workspaceEnv, "USE_MEMORY_TOOLS"),
      agentModel: str(agentsConfig?.model),
      approvals: rules.length
        ? { rules, timeoutSeconds: num(approvalsRaw?.timeoutSeconds) ?? 300 }
        : null,
      globalMemory: fs.existsSync(path.join(MEMORY, "global", "MEMORY.md")),
    },
  };
}

export function readSkill(
  scope: string,
  name: string,
  session: string,
): {
  name: string;
  title: string;
  body: string;
  location: string;
  installedOn: string[];
} | null {
  if (!/^[\w.-]+$/.test(name)) return null;
  const root =
    scope === "global"
      ? path.join(SLACK, "skills", name)
      : session && sessionNames().includes(session)
        ? path.join(SLACK, session, "skills", name)
        : null;
  if (!root) return null;
  const resolved = path.resolve(root);
  if (!resolved.startsWith(path.resolve(SLACK) + path.sep)) return null;
  const body = readText(path.join(resolved, "SKILL.md"));
  if (body == null) return null;
  const installedOn = sessionNames().filter((folder) =>
    fs.existsSync(path.join(SLACK, folder, "skills", name, "SKILL.md")),
  );
  const location =
    scope === "global"
      ? `~/relay01/slack/skills/${name}`
      : `~/relay01/slack/${session}/skills/${name}`;
  return { name, title: heading(body, name), body, location, installedOn };
}

let cache: { at: number; data: ConsoleData } | null = null;

export async function getModel(): Promise<ConsoleData> {
  if (cache && Date.now() - cache.at < 4000) return cache.data;
  const data = await buildModel();
  cache = { at: Date.now(), data };
  return data;
}

export function knownAutomation(
  data: ConsoleData,
  kind: string,
  session: string,
  id: string,
): boolean {
  return data.automations.some(
    (row) => row.kind === kind && row.session === session && row.id === id,
  );
}
