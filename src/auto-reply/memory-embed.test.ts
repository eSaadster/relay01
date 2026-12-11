import { existsSync } from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  decodeVectors,
  embedLocal,
  localModelDir,
  stopLocalEmbedder,
} from "./memory-embed.js";

describe("decodeVectors", () => {
  it("splits a little-endian float32 matrix into rows", () => {
    const flat = Float32Array.from([1, 2, 3, 4, 5, 6]);
    const b64 = Buffer.from(flat.buffer).toString("base64");
    expect(decodeVectors(b64, 3).map((r) => [...r])).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
  });
});

// Runs only where the model has been downloaded (set MEMORY_EMBED_MODEL_DIR).
const modelDir = localModelDir();
const haveModel = existsSync(
  path.join(modelDir, "onnx", "text_model_int8.onnx"),
);

describe.skipIf(!haveModel)("local OmniDeBERTa worker", () => {
  afterAll(() => stopLocalEmbedder());

  it("ranks the related document first", async () => {
    const docs = [
      "Priya is the on-call lead for the payments service.",
      "The office coffee machine broke.",
    ];
    const [payments, coffee] = (await embedLocal(docs, "document")) ?? [];
    const [q] =
      (await embedLocal(["where can I get espresso?"], "query")) ?? [];
    expect(q).toHaveLength(768);
    const score = (v: Float32Array) => v.reduce((s, x, i) => s + x * q[i], 0);
    expect(score(coffee)).toBeGreaterThan(score(payments));
  }, 60_000);
});
