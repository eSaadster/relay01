import type { AutomationRow } from "../console/model.js";

export const HOME_RUN = "home_run";
const MAX_ROWS = 40;

type Block = Record<string, unknown>;

export function runValue(
  row: Pick<AutomationRow, "kind" | "session" | "id">,
): string {
  return JSON.stringify({ k: row.kind, s: row.session, i: row.id });
}

export function readRunValue(
  value: string | undefined,
): { kind: "click" | "event"; session: string; id: string } | null {
  try {
    const v = JSON.parse(value ?? "") as {
      k?: unknown;
      s?: unknown;
      i?: unknown;
    };
    if (
      (v.k !== "click" && v.k !== "event") ||
      typeof v.s !== "string" ||
      typeof v.i !== "string"
    )
      return null;
    return { kind: v.k, session: v.s, id: v.i };
  } catch {
    return null;
  }
}

function ago(ms: number | null, now: number): string {
  if (!ms) return "never run";
  const mins = Math.round((now - ms) / 60_000);
  if (mins < 1) return "ran just now";
  if (mins < 60) return `ran ${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `ran ${hours}h ago`;
  return `ran ${Math.round(hours / 24)}d ago`;
}

const ICON: Record<AutomationRow["status"], string> = {
  On: "🟢",
  Off: "⚪",
  Error: "🔴",
  Scheduled: "🕒",
};

function rowText(row: AutomationRow, now: number): string {
  const tz = row.timezone ? ` (${row.timezone})` : "";
  const result = row.lastResult ? ` · ${row.lastResult}` : "";
  const schedule =
    row.kind === "task"
      ? `${row.runs} run${row.runs === 1 ? "" : "s"}`
      : `\`${row.schedule}\`${tz}`;
  return `${ICON[row.status]} *${row.name}*\n${schedule} · ${ago(row.lastRunMs, now)}${result}`;
}

function rowBlock(row: AutomationRow, now: number): Block {
  const block: Block = {
    type: "section",
    text: { type: "mrkdwn", text: rowText(row, now) },
  };
  if (row.kind !== "task")
    block.accessory = {
      type: "button",
      action_id: HOME_RUN,
      text: { type: "plain_text", text: "Run now" },
      value: runValue(row),
    };
  return block;
}

function group(
  title: string,
  hint: string,
  rows: AutomationRow[],
  empty: string,
  now: number,
): Block[] {
  const shown = rows.slice(0, MAX_ROWS);
  return [
    { type: "header", text: { type: "plain_text", text: title } },
    { type: "context", elements: [{ type: "mrkdwn", text: hint }] },
    ...(shown.length
      ? shown.map((row) => rowBlock(row, now))
      : [{ type: "section", text: { type: "mrkdwn", text: `_${empty}_` } }]),
    ...(rows.length > shown.length
      ? [
          {
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `…and ${rows.length - shown.length} more on the dashboard`,
              },
            ],
          },
        ]
      : []),
  ];
}

export function homeTabView(
  rows: AutomationRow[],
  now = Date.now(),
): { type: "home"; blocks: Block[] } {
  const order = { Error: 0, On: 1, Scheduled: 2, Off: 3 };
  const sorted = [...rows].sort(
    (a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name),
  );
  const own = sorted.filter((r) => r.kind !== "task");
  const tasks = sorted.filter((r) => r.kind === "task");
  return {
    type: "home",
    blocks: [
      ...group(
        "Relay schedules",
        "Checks and events relay runs on its own timer. Ask relay in Messages to add, change or pause one.",
        own,
        "No schedules yet. Try: “check example.com every hour and tell me if it changes”.",
        now,
      ),
      { type: "divider" },
      ...group(
        "Slack tasks",
        "Recurring tasks you set up in the Tasks tab. Slack keeps the schedule, so relay only sees them once they have run.",
        tasks,
        "None seen yet. Add one in the Tasks tab.",
        now,
      ),
    ],
  };
}
