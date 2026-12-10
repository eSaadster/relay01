import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { SuggestedPrompt } from "./agent-api.js";

export const PROMPTS_EVERY_MS = 10 * 60 * 1000;
export const FEEDBACK_ACTION = "agent_feedback";
export const FEEDBACK_MODAL = "agent_feedback_detail";
const MAX_PROMPT_TITLE = 40;

export const DEFAULT_PROMPTS: SuggestedPrompt[] = [
  {
    title: "What can you do?",
    message: "What can you do for me? Give me a few concrete examples.",
  },
  {
    title: "What do you remember about me?",
    message: "Summarize what you remember about me and my work.",
  },
  {
    title: "Show my scheduled checks",
    message: "List my scheduled checks and events, and when each runs next.",
  },
  {
    title: "Plan my day",
    message: "Help me plan my day. Ask me what's on my plate first.",
  },
];

export const WELCOME_TEXT =
  "Hi, I'm relay. Each conversation here is its own thread, and I remember you across all of them. Pick a suggestion or just tell me what you need.";

export function parsePrompts(raw: unknown): SuggestedPrompt[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (raw as { prompts?: unknown }).prompts
      : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((p) => {
    if (typeof p === "string" && p.trim())
      return [{ title: p.trim(), message: p.trim() }];
    if (!p || typeof p !== "object") return [];
    const { title, message } = p as Record<string, unknown>;
    if (typeof title !== "string" || !title.trim()) return [];
    return [
      {
        title: title.trim(),
        message:
          typeof message === "string" && message.trim()
            ? message.trim()
            : title.trim(),
      },
    ];
  });
}

export function buildSuggestedPrompts(input: {
  custom?: SuggestedPrompt[];
  clicks?: { name: string; enabled?: boolean }[];
}): SuggestedPrompt[] {
  const click = input.clicks?.find((c) => c.enabled !== false && c.name);
  const fromClick: SuggestedPrompt[] = click
    ? [
        {
          title: `Run "${click.name}" now`,
          message: `Run my "${click.name}" check now and tell me what you find.`,
        },
      ]
    : [];
  const seen = new Set<string>();
  return [...(input.custom ?? []), ...fromClick, ...DEFAULT_PROMPTS]
    .map((p) => ({ ...p, title: p.title.slice(0, MAX_PROMPT_TITLE) }))
    .filter((p) => {
      const key = p.title.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 4);
}

export function feedbackBlock() {
  return {
    type: "context_actions",
    elements: [
      {
        type: "feedback_buttons",
        action_id: FEEDBACK_ACTION,
        positive_button: {
          text: { type: "plain_text", text: "Good response" },
          accessibility_label: "Mark this response as good",
          value: "good",
        },
        negative_button: {
          text: { type: "plain_text", text: "Bad response" },
          accessibility_label: "Mark this response as bad",
          value: "bad",
        },
      },
    ],
  };
}

export interface FeedbackContext {
  sessionName: string;
  text: string;
}

export function feedbackModal(context: FeedbackContext) {
  return {
    type: "modal",
    callback_id: FEEDBACK_MODAL,
    private_metadata: JSON.stringify({
      sessionName: context.sessionName,
      text: context.text.slice(0, 2000),
    }),
    title: { type: "plain_text", text: "What went wrong?" },
    submit: { type: "plain_text", text: "Send" },
    close: { type: "plain_text", text: "Skip" },
    blocks: [
      {
        type: "input",
        block_id: "detail",
        optional: true,
        label: { type: "plain_text", text: "Tell relay what to do better" },
        element: {
          type: "plain_text_input",
          action_id: "text",
          multiline: true,
          max_length: 500,
        },
      },
    ],
  };
}

export function readFeedbackSubmission(view: {
  private_metadata?: string;
  state?: {
    values?: Record<string, Record<string, { value?: string | null }>>;
  };
}): (FeedbackContext & { detail: string }) | undefined {
  try {
    const meta = JSON.parse(view.private_metadata ?? "") as FeedbackContext;
    if (typeof meta.sessionName !== "string") return undefined;
    const detail = view.state?.values?.detail?.text?.value?.trim() ?? "";
    return { sessionName: meta.sessionName, text: meta.text ?? "", detail };
  } catch {
    return undefined;
  }
}

interface HomeRecord {
  welcomedAt?: number;
  promptedAt?: number;
}

export class AgentHome {
  private users: Record<string, HomeRecord>;

  constructor(private file: string | null) {
    this.users =
      file && existsSync(file) ? safeParse(readFileSync(file, "utf8")) : {};
  }

  opened(
    user: string,
    now = Date.now(),
  ): { welcome: boolean; prompts: boolean } {
    const rec = (this.users[user] ??= {});
    const welcome = rec.welcomedAt === undefined;
    const prompts =
      rec.promptedAt === undefined || now - rec.promptedAt >= PROMPTS_EVERY_MS;
    if (welcome) rec.welcomedAt = now;
    if (prompts) rec.promptedAt = now;
    if (welcome || prompts) this.save();
    return { welcome, prompts };
  }

  private save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.users));
    renameSync(tmp, this.file);
  }
}

function safeParse(text: string): Record<string, HomeRecord> {
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}
