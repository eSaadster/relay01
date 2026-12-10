import { renderStepChecklist, type Step } from "./checklist.js";

export const PROGRESS_EVERY_MS = 2000;
export const MAX_SHOWN_STEPS = 12;
const MAX_DETAIL = 50;

export interface RunStepEvent {
  id: string;
  tool: string;
  phase: "start" | "end";
  isError?: boolean;
  args?: unknown;
  stage?: string;
}

export type RunOutcome = "completed" | "failed" | "timeout" | "stopped";

interface RunState {
  runId: string;
  channel: string;
  threadTs: string;
  ts?: string;
  steps: Map<string, Step>;
  stage?: string;
  outcome?: RunOutcome;
  dirty: boolean;
  timer?: NodeJS.Timeout;
  writing: Promise<void>;
}

export interface RunProgressDeps {
  post(
    channel: string,
    threadTs: string,
    text: string,
  ): Promise<string | undefined>;
  update(channel: string, ts: string, text: string): Promise<void>;
  label(tool: string): string;
  warn(message: string): void;
}

const CHILD_LABELS: Record<string, string> = {
  execute: "Running code",
  execfs: "Running code",
  read: "Reading file",
  write: "Writing file",
  writeFile: "Writing file",
  edit: "Editing file",
  bash: "Running command",
  grep: "Searching files",
  find: "Finding files",
  ls: "Listing files",
};

export function childToolLabel(
  tool: string,
  fallback: (tool: string) => string,
): string {
  const name = tool.replace(/^tools\./, "");
  return CHILD_LABELS[name] ?? fallback(name);
}

function codeSummary(code: string): string | undefined {
  const lines = code
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const comment = lines.find((l) => /^(\/\/|#)/.test(l));
  return comment?.replace(/^(\/\/+|#+)\s*/, "") || undefined;
}

export function stepDetail(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const value = [
    a.query,
    a.url,
    a.command,
    a.path,
    a.task,
    typeof a.code === "string" ? codeSummary(a.code) : undefined,
  ].find((v): v is string => typeof v === "string" && !!v.trim());
  if (!value) return "";
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL - 1)}…` : flat;
}

const OUTCOME: Record<RunOutcome, string> = {
  completed: "✅ finished",
  failed: "❌ failed",
  timeout: "⌛ timed out",
  stopped: "⏹️ stopped",
};

export function renderRunProgress(input: {
  runId: string;
  steps: Step[];
  stage?: string;
  outcome?: RunOutcome;
}): string {
  const state = input.outcome ? OUTCOME[input.outcome] : "⚙️ running";
  const done = input.steps.filter((s) => s.state !== "run").length;
  const head = `*Background run \`${input.runId}\`* · ${state} · ${done}/${input.steps.length} steps${input.stage ? ` · ${input.stage}` : ""}`;
  const hidden = Math.max(0, input.steps.length - MAX_SHOWN_STEPS);
  const shown = input.steps
    .slice(hidden)
    .map((s) =>
      input.outcome && s.state === "run" ? { ...s, state: "err" as const } : s,
    );
  const lines = [
    head,
    ...(hidden ? [`_…${hidden} earlier step${hidden === 1 ? "" : "s"}_`] : []),
    ...(shown.length ? [renderStepChecklist(shown)] : []),
  ];
  return lines.join("\n");
}

export class RunProgress {
  private runs = new Map<string, RunState>();

  constructor(
    private deps: RunProgressDeps,
    private everyMs = PROGRESS_EVERY_MS,
  ) {}

  step(
    run: { id: string; channel: string; threadTs: string },
    event: RunStepEvent,
  ) {
    let state = this.runs.get(run.id);
    if (!state) {
      state = {
        runId: run.id,
        channel: run.channel,
        threadTs: run.threadTs,
        steps: new Map(),
        dirty: false,
        writing: Promise.resolve(),
      };
      this.runs.set(run.id, state);
    }
    if (event.stage) state.stage = event.stage;
    const known = state.steps.get(event.id);
    if (event.phase === "start") {
      const detail = stepDetail(event.args);
      const label = this.deps.label(event.tool);
      state.steps.set(event.id, {
        label: detail ? `${label}: ${detail}` : label,
        state: "run",
      });
    } else if (known) {
      known.state = event.isError ? "err" : "ok";
    } else {
      state.steps.set(event.id, {
        label: this.deps.label(event.tool),
        state: event.isError ? "err" : "ok",
      });
    }
    this.schedule(state);
  }

  async finish(runId: string, outcome: RunOutcome): Promise<void> {
    const state = this.runs.get(runId);
    if (!state) return;
    state.outcome = outcome;
    clearTimeout(state.timer);
    state.timer = undefined;
    state.dirty = true;
    await this.flush(state);
    this.runs.delete(runId);
  }

  private schedule(state: RunState) {
    state.dirty = true;
    if (state.timer) return;
    const wait = state.ts ? this.everyMs : 0;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.flush(state);
    }, wait);
    state.timer.unref?.();
  }

  private flush(state: RunState): Promise<void> {
    state.writing = state.writing.then(async () => {
      if (!state.dirty) return;
      state.dirty = false;
      const text = renderRunProgress({
        runId: state.runId,
        steps: [...state.steps.values()],
        stage: state.stage,
        outcome: state.outcome,
      });
      try {
        if (state.ts) await this.deps.update(state.channel, state.ts, text);
        else
          state.ts = await this.deps.post(state.channel, state.threadTs, text);
      } catch (err) {
        this.deps.warn(`run progress ${state.runId}: ${err}`);
      }
    });
    return state.writing;
  }
}
