import type { MessageMetadata } from "@slack/web-api";
import type { UiCard, UiSpec } from "./blocks.js";

export const CARD_EVENT_TYPE = "relay_card";
export const LINK_VALUE = "link";
const MAX_METADATA_CHARS = 8000;
const MAX_BUTTON_VALUE = 2000;
const MAX_ITEMS = 50;

export interface LiveSource {
  tool: string;
  args: Record<string, unknown>;
}

export interface TemplateButton {
  text: string;
  actionId: string;
  url?: string;
  style?: "primary" | "danger";
  replay?: Record<string, unknown>;
}

export interface CardTemplate
  extends Omit<UiSpec, "table" | "cards" | "buttons"> {
  table?: {
    headers: string[];
    rows?: (string | number)[][];
    rowsFrom?: { path: string; columns: string[] };
  };
  cards?: UiCard[];
  cardsFrom?: { path: string; card: UiCard };
  buttons?: TemplateButton[];
}

export interface LiveCardState {
  session: string;
  source: LiveSource;
  template: CardTemplate;
}

export type CardMetadata = MessageMetadata;

export interface ToolOutput {
  content: Array<{ type: string; text?: string }>;
  details?: unknown;
}

export function toolData(result: ToolOutput): unknown {
  if (result.details && typeof result.details === "object")
    return result.details;
  const text = result.content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n")
    .trim();
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

export function lookup(scope: unknown, path: string): unknown {
  let cur: unknown = scope;
  for (const key of path.split(".").filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function resolve(scope: unknown, path: string): unknown {
  const direct = lookup(scope, path);
  if (direct !== undefined) return direct;
  return lookup((scope as { data?: unknown } | undefined)?.data, path);
}

export function mergeArgs(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    const prev = out[k];
    out[k] = isPlainObject(prev) && isPlainObject(v) ? mergeArgs(prev, v) : v;
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function show(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

export function fill(text: string, scope: unknown): string {
  return text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, path: string) =>
    show(resolve(scope, path)),
  );
}

function fillCard(card: UiCard, scope: unknown): UiCard {
  return {
    title: fill(card.title, scope),
    url: card.url ? fill(card.url, scope) : undefined,
    status: card.status ? fill(card.status, scope) : undefined,
    badges: card.badges?.map((b) => fill(b, scope)).filter(Boolean),
    body: card.body ? fill(card.body, scope) : undefined,
    fields: card.fields?.map((f) => ({
      label: fill(f.label, scope),
      value: fill(f.value, scope),
    })),
  };
}

function items(scope: unknown, path: string): unknown[] {
  const list = resolve(scope, path);
  return Array.isArray(list) ? list.slice(0, MAX_ITEMS) : [];
}

export function bindingReport(
  t: CardTemplate,
  scope: Record<string, unknown>,
): string {
  const lists = [t.cardsFrom?.path, t.table?.rowsFrom?.path].filter(
    (p): p is string => !!p,
  );
  if (!lists.length) return "";
  const counts = lists.map((p) => `${p}: ${items(scope, p).length} item(s)`);
  if (lists.every((p) => items(scope, p).length > 0))
    return ` Bound ${counts.join(", ")}.`;
  const data = scope.data;
  const keys = isPlainObject(data)
    ? Object.keys(data).slice(0, 20).join(", ")
    : Array.isArray(data)
      ? "(top level is an array: use path `data`)"
      : typeof data;
  const preview = JSON.stringify(data)?.slice(0, 400) ?? "";
  return ` WARNING: ${counts.join(", ")}. The source returned keys: ${keys}. Preview: ${preview}. Fix the path or the source args and call render_ui again.`;
}

export function bindTemplate(
  t: CardTemplate,
  scope: Record<string, unknown>,
): UiSpec {
  const ui: UiSpec = {
    title: t.title ? fill(t.title, scope) : undefined,
    context: t.context?.map((c) => fill(c, scope)).filter(Boolean),
    paragraphs: t.paragraphs?.map((p) => fill(p, scope)).filter(Boolean),
    fields: t.fields?.map((f) => ({
      label: fill(f.label, scope),
      value: fill(f.value, scope),
    })),
    bars: t.bars,
  };
  const each = t.cardsFrom;
  const cards = [
    ...(t.cards ?? []).map((c) => fillCard(c, scope)),
    ...(each
      ? items(scope, each.path).map((item) =>
          fillCard(each.card, { ...scope, item }),
        )
      : []),
  ];
  if (cards.length) ui.cards = cards;
  if (t.table) {
    const from = t.table.rowsFrom;
    const rows = from
      ? items(scope, from.path).map((item) =>
          from.columns.map((col) => {
            const v = lookup(item, col);
            return typeof v === "number" ? v : show(v);
          }),
        )
      : (t.table.rows ?? []).map((r) =>
          r.map((c) => (typeof c === "string" ? fill(c, scope) : c)),
        );
    ui.table = { headers: t.table.headers, rows };
  }
  if (t.buttons?.length) {
    ui.buttons = t.buttons.map((b) => ({
      text: fill(b.text, scope),
      actionId: b.actionId,
      url: b.url ? fill(b.url, scope) : undefined,
      style: b.style,
      value: b.url ? LINK_VALUE : b.replay ? encodeReplay(b.replay) : undefined,
    }));
  }
  return ui;
}

export function encodeReplay(
  args: Record<string, unknown>,
): string | undefined {
  const value = JSON.stringify({ replay: args });
  return value.length <= MAX_BUTTON_VALUE ? value : undefined;
}

export function decodeReplay(
  value: string | undefined,
): Record<string, unknown> | undefined {
  if (!value || value === LINK_VALUE) return undefined;
  try {
    const parsed = JSON.parse(value) as { replay?: unknown };
    return parsed.replay && typeof parsed.replay === "object"
      ? (parsed.replay as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function encodeCard(state: LiveCardState): CardMetadata | undefined {
  const payload = {
    session: state.session,
    tool: state.source.tool,
    args: JSON.stringify(state.source.args),
    template: JSON.stringify(state.template),
  };
  if (JSON.stringify(payload).length > MAX_METADATA_CHARS) return undefined;
  return { event_type: CARD_EVENT_TYPE, event_payload: payload };
}

export function decodeCard(meta: unknown): LiveCardState | undefined {
  const m = meta as
    | { event_type?: string; event_payload?: Record<string, unknown> }
    | undefined;
  const p = m?.event_payload;
  if (m?.event_type !== CARD_EVENT_TYPE || !p) return undefined;
  try {
    return {
      session: String(p.session),
      source: { tool: String(p.tool), args: JSON.parse(String(p.args)) },
      template: JSON.parse(String(p.template)),
    };
  } catch {
    return undefined;
  }
}

export function cardScope(
  data: unknown,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return {
    data,
    args,
    now: new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC",
  };
}

export function clickPrompt(click: {
  userName: string;
  label?: string;
  actionId: string;
  cardText?: string;
}): string {
  const label = click.label ? `"${click.label}"` : "a button";
  const card = click.cardText
    ? ` on your card "${click.cardText.slice(0, 200)}"`
    : " on your card";
  return `[Button click] ${click.userName} clicked ${label} (action_id: ${click.actionId})${card}. Respond to that action.`;
}
