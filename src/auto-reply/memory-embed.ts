// Local CPU embedder for the memory bank (MEMORY_EMBEDDINGS=local).
//
// Runs memory-embed-worker.py (OmniDeBERTa-100M-A30M-Embedder, int8 ONNX) as
// one long-lived child process and talks JSON lines over stdin/stdout, so the
// model loads once and no text leaves the machine. The worker is started on
// first use, stopped after IDLE_MS without requests, and after a crash left
// alone for RETRY_MS so a broken setup costs one warning, not one per call.
//
// Config:
//   MEMORY_EMBED_MODEL_DIR  model folder (tokenizer.json, onnx/text_model_int8.onnx);
//                           default ~/relay01/models/OmniDeBERTa-100M-A30M-Embedder
//   MEMORY_EMBED_PYTHON     interpreter, default python3
//
// The worker needs numpy, onnxruntime and tokenizers. relay01 runs with a
// per-instance HOME, which hides the real user's site-packages, so
// PYTHONUSERBASE points back at the account's own ~/.local.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const LOCAL_EMBEDDER_ID = "local:omnideberta-100m-a30m:768";
export const QUERY_PROMPT = "task: search result | query: ";
export const DOCUMENT_PROMPT = "title: none | text: ";

const IDLE_MS = 10 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const START_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

const WORKER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "memory-embed-worker.py",
);

export function localModelDir(): string {
  return (
    process.env.MEMORY_EMBED_MODEL_DIR ||
    path.join(
      os.homedir(),
      "relay01",
      "models",
      "OmniDeBERTa-100M-A30M-Embedder",
    )
  );
}

interface Pending {
  resolve: (v: Float32Array[]) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** Decode the worker's base64 little-endian float32 matrix into rows. */
export function decodeVectors(b64: string, dim: number): Float32Array[] {
  const bytes = Buffer.from(b64, "base64");
  const all = new Float32Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
  const rows: Float32Array[] = [];
  for (let i = 0; i + dim <= all.length; i += dim)
    rows.push(all.slice(i, i + dim));
  return rows;
}

class LocalEmbedder {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private idle?: NodeJS.Timeout;
  private failedAt = 0;

  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (Date.now() - this.failedAt < RETRY_MS) return null;
    try {
      await this.start();
      const vectors = await this.request(texts);
      if (vectors.length !== texts.length)
        throw new Error(
          `worker returned ${vectors.length} vectors for ${texts.length} texts`,
        );
      return vectors;
    } catch (err) {
      this.failedAt = Date.now();
      console.warn(
        `[memory-embed] WARNING: Local embedding failed, semantic recall skipped for ${RETRY_MS / 60000} min: ${err}`,
      );
      this.stop();
      return null;
    } finally {
      this.armIdle();
    }
  }

  stop(): void {
    clearTimeout(this.idle);
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("embedder stopped"));
    }
    this.pending.clear();
    if (child && child.exitCode === null) child.kill();
  }

  private armIdle() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS);
    this.idle.unref?.();
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const dir = localModelDir();
    const model = path.join(dir, "onnx", "text_model_int8.onnx");
    if (!existsSync(model) || !existsSync(path.join(dir, "tokenizer.json"))) {
      return Promise.reject(new Error(`model files missing in ${dir}`));
    }
    const child = spawn(
      process.env.MEMORY_EMBED_PYTHON || "python3",
      [WORKER, dir],
      {
        env: {
          ...process.env,
          PYTHONUSERBASE: path.join(os.userInfo().homedir, ".local"),
          PYTHONUNBUFFERED: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });

    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("worker did not start in time")),
        START_TIMEOUT_MS,
      );
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let msg: {
          ready?: boolean;
          id?: number;
          dim?: number;
          vectors?: string;
          error?: string;
        };
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.ready) {
          clearTimeout(timer);
          resolve();
          return;
        }
        const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
        if (!p || msg.id === undefined) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error || !msg.vectors || !msg.dim)
          p.reject(new Error(msg.error ?? "empty reply"));
        else p.resolve(decodeVectors(msg.vectors, msg.dim));
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        const err = new Error(
          `worker exited (${code}): ${stderr.trim().split("\n").slice(-3).join(" | ")}`,
        );
        reject(err);
        if (this.child === child) {
          for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(err);
          }
          this.pending.clear();
          this.child = undefined;
          this.ready = undefined;
        }
      });
    });
    return this.ready;
  }

  private request(texts: string[]): Promise<Float32Array[]> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("worker not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("worker timed out"));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, texts })}\n`);
    });
  }
}

const shared = new LocalEmbedder();

/** Embed texts locally; null when the worker is unavailable. */
export function embedLocal(
  texts: string[],
  kind: "query" | "document",
): Promise<Float32Array[] | null> {
  const prompt = kind === "query" ? QUERY_PROMPT : DOCUMENT_PROMPT;
  return shared.embed(texts.map((t) => prompt + t));
}

export function stopLocalEmbedder(): void {
  shared.stop();
}
