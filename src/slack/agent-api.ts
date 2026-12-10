import type {
  ChatAppendStreamArguments,
  ChatStopStreamArguments,
  WebClient,
} from "@slack/web-api";

export type StreamChunk = NonNullable<
  ChatAppendStreamArguments["chunks"]
>[number];
export type SessionStatus = "processing" | "active" | "suspended" | "closed";
export type SuggestedPrompt = { title: string; message: string };
export type ErrorClass = "capability" | "transient" | "other";

export type AgentResult<T = void> =
  | { ok: true; value: T }
  | { ok: false; error: string; errorClass: ErrorClass };

const CAPABILITY = new Set([
  "unknown_method",
  "missing_scope",
  "not_allowed",
  "not_allowed_token_type",
  "feature_not_enabled",
  "method_not_supported_for_channel_type",
  "streaming_mode_mismatch",
  "invalid_arguments",
]);

const TRANSIENT = new Set([
  "ratelimited",
  "rate_limited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);

export function classifyError(error: string): ErrorClass {
  if (CAPABILITY.has(error)) return "capability";
  if (TRANSIENT.has(error)) return "transient";
  return "other";
}

function errorCode(e: unknown): string {
  const err = e as {
    data?: { error?: string };
    code?: string;
    message?: string;
  };
  return err.data?.error ?? err.code ?? err.message ?? String(e);
}

async function call<T>(fn: () => Promise<T>): Promise<AgentResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    const error = errorCode(e);
    return { ok: false, error, errorClass: classifyError(error) };
  }
}

export interface StartStreamInput {
  channel: string;
  threadTs: string;
  userId: string;
  chunks: StreamChunk[];
  plan?: boolean;
}

export interface StopStreamInput {
  chunks?: StreamChunk[];
  blocks?: ChatStopStreamArguments["blocks"];
  metadata?: ChatStopStreamArguments["metadata"];
  sessionStatus?: SessionStatus;
}

export class AgentApi {
  constructor(
    private readonly web: WebClient,
    readonly teamId: string,
  ) {}

  setStatus(channel: string, threadTs: string, status: SessionStatus) {
    return call(async () => {
      await this.web.apiCall("agents.sessions.setStatus", {
        channel_id: channel,
        thread_ts: threadTs,
        status,
      });
    });
  }

  rename(channel: string, threadTs: string, title: string) {
    return call(async () => {
      await this.web.apiCall("agents.sessions.rename", {
        channel_id: channel,
        thread_ts: threadTs,
        title,
      });
    });
  }

  setSuggestedPrompts(
    channel: string,
    prompts: SuggestedPrompt[],
    options: { title?: string; threadTs?: string } = {},
  ) {
    return call(async () => {
      await this.web.apiCall("assistant.threads.setSuggestedPrompts", {
        channel_id: channel,
        prompts: prompts.slice(0, 4),
        ...(options.title ? { title: options.title } : {}),
        ...(options.threadTs ? { thread_ts: options.threadTs } : {}),
      });
    });
  }

  startStream(input: StartStreamInput) {
    return call(async () => {
      const res = await this.web.chat.startStream({
        channel: input.channel,
        thread_ts: input.threadTs,
        recipient_user_id: input.userId,
        recipient_team_id: this.teamId,
        chunks: input.chunks,
        ...(input.plan ? { task_display_mode: "plan" } : {}),
      });
      return res.ts as string;
    });
  }

  append(channel: string, ts: string, chunks: StreamChunk[]) {
    return call(async () => {
      await this.web.chat.appendStream({ channel, ts, chunks });
    });
  }

  stop(channel: string, ts: string, input: StopStreamInput = {}) {
    return call(async () => {
      await this.web.chat.stopStream({
        channel,
        ts,
        ...(input.chunks ? { chunks: input.chunks } : {}),
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
        ...(input.sessionStatus ? { session_status: input.sessionStatus } : {}),
      } as ChatStopStreamArguments);
    });
  }
}
