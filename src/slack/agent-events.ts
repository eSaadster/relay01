export interface ContextEntity {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export type AgentEvent =
  | {
      kind: "session_stopped";
      channel: string;
      threadTs: string;
      user: string;
      streamingTs: string[];
    }
  | {
      kind: "title_changed";
      channel: string;
      threadTs: string;
      title: string;
      previousTitle?: string;
      user?: string;
    }
  | {
      kind: "home_opened";
      user: string;
      channel?: string;
      entities: ContextEntity[];
    }
  | { kind: "home_tab"; user: string; channel?: string }
  | {
      kind: "context_changed";
      user: string;
      channel?: string;
      entities: ContextEntity[];
    };

export const AGENT_EVENT_TYPES = [
  "agent_session_stopped",
  "agent_session_title_changed",
  "app_home_opened",
  "app_context_changed",
] as const;

type Raw = Record<string, unknown>;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v : undefined;

export function entitiesOf(e: Raw): ContextEntity[] {
  const ctx = (e.app_context ?? e.context) as Raw | undefined;
  const list = e.entities ?? ctx?.entities;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (x): x is ContextEntity =>
      !!x && typeof x === "object" && typeof (x as Raw).type === "string",
  );
}

export function parseAgentEvent(raw: unknown): AgentEvent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const e = raw as Raw;
  const channel = str(e.channel) ?? str(e.channel_id);
  const threadTs = str(e.thread_ts);
  const user = str(e.user) ?? str(e.user_id);
  switch (e.type) {
    case "agent_session_stopped":
      if (!channel || !threadTs || !user) return undefined;
      return {
        kind: "session_stopped",
        channel,
        threadTs,
        user,
        streamingTs: Array.isArray(e.streaming_message_ts)
          ? e.streaming_message_ts.filter(
              (t): t is string => typeof t === "string",
            )
          : [],
      };
    case "agent_session_title_changed": {
      const title = str(e.title);
      if (!channel || !threadTs || !title) return undefined;
      return {
        kind: "title_changed",
        channel,
        threadTs,
        title,
        previousTitle: str(e.previous_title),
        user,
      };
    }
    case "app_home_opened":
      if (!user) return undefined;
      if (e.tab === "home") return { kind: "home_tab", user, channel };
      if (e.tab !== "messages") return undefined;
      return { kind: "home_opened", user, channel, entities: entitiesOf(e) };
    case "app_context_changed":
      if (!user) return undefined;
      return {
        kind: "context_changed",
        user,
        channel,
        entities: entitiesOf(e),
      };
    default:
      return undefined;
  }
}
