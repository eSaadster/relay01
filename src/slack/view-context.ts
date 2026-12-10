import type { ContextEntity } from "./agent-events.js";

export const VIEW_TTL_MS = 30 * 60 * 1000;
export const CONTEXT_MESSAGES = 10;
const MAX_LINE = 300;

export type ViewEntity =
  | { kind: "channel"; channel: string }
  | { kind: "message"; channel: string; ts: string }
  | { kind: "other"; type: string; ref?: string };

export function normalizeEntities(list: ContextEntity[]): ViewEntity[] {
  return list.flatMap((e): ViewEntity[] => {
    const type = e.type.replace(/^slack#\/types\//, "");
    const value = e.value as unknown;
    if (type === "channel_id" && typeof value === "string")
      return [{ kind: "channel", channel: value }];
    if (type === "message_context" && value && typeof value === "object") {
      const v = value as { channel_id?: unknown; message_ts?: unknown };
      if (typeof v.channel_id === "string" && typeof v.message_ts === "string")
        return [{ kind: "message", channel: v.channel_id, ts: v.message_ts }];
    }
    return [
      {
        kind: "other",
        type,
        ref: typeof value === "string" ? value : (e.id ?? undefined),
      },
    ];
  });
}

export class ViewContexts {
  private views = new Map<string, { entities: ViewEntity[]; at: number }>();

  set(user: string, entities: ViewEntity[], now = Date.now()) {
    this.views.set(user, { entities, at: now });
  }

  get(user: string, now = Date.now()): ViewEntity[] {
    const view = this.views.get(user);
    if (!view || now - view.at > VIEW_TTL_MS) return [];
    return view.entities;
  }
}

export type ConversationKind = "public" | "private" | "im" | "mpim" | "unknown";

export interface ConversationInfo {
  kind: ConversationKind;
  name?: string;
  botMember: boolean;
}

export interface ContextLine {
  user: string;
  text: string;
}

export function contentAllowed(info: ConversationInfo | undefined): boolean {
  return (
    !!info &&
    info.botMember &&
    (info.kind === "public" || info.kind === "private")
  );
}

export interface ContextLookups {
  info(channel: string): Promise<ConversationInfo | undefined>;
  messages(
    entity: ViewEntity & { kind: "channel" | "message" },
  ): Promise<ContextLine[]>;
}

const clip = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_LINE ? `${flat.slice(0, MAX_LINE - 1)}…` : flat;
};

function describe(channel: string, info: ConversationInfo | undefined) {
  if (!info || info.kind === "unknown") return `conversation ${channel}`;
  if (info.kind === "im" || info.kind === "mpim")
    return "a direct message conversation";
  const label = info.name ? `#${info.name}` : channel;
  return `${info.kind} channel ${label} (<#${channel}>)`;
}

export async function formatContextPrompt(
  entities: ViewEntity[],
  lookups: ContextLookups,
): Promise<{ text: string; injected: string[] }> {
  const parts: string[] = [];
  const injected: string[] = [];
  for (const entity of entities) {
    if (entity.kind === "other") {
      parts.push(
        `- ${entity.type.replace(/_/g, " ")}${entity.ref ? ` ${entity.ref}` : ""} (pointer only)`,
      );
      injected.push(`${entity.type}:pointer`);
      continue;
    }
    const info = await lookups.info(entity.channel);
    const where = describe(entity.channel, info);
    const head =
      entity.kind === "message"
        ? `- A message in ${where} (ts ${entity.ts})`
        : `- ${where[0].toUpperCase()}${where.slice(1)}`;
    if (!contentAllowed(info)) {
      parts.push(
        `${head}. Content not shared${info?.botMember ? "" : ": relay is not a member"}.`,
      );
      injected.push(`${entity.channel}:pointer`);
      continue;
    }
    const lines = await lookups.messages(entity).catch(() => []);
    parts.push(
      lines.length
        ? `${head}. Recent messages:\n${lines.map((l) => `  <@${l.user}>: ${clip(l.text)}`).join("\n")}`
        : `${head}.`,
    );
    injected.push(`${entity.channel}:${lines.length}`);
  }
  if (!parts.length) return { text: "", injected };
  return {
    text: `\n\n## Current Slack context\nThe user is looking at this in Slack while talking to you. Use it only if it is relevant.\n${parts.join("\n")}`,
    injected,
  };
}
