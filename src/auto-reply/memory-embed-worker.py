"""Local text embedder for the memory bank (MEMORY_EMBEDDINGS=local).

Runs OmniDeBERTa-Embedder's int8 ONNX text graph on CPU. memory-bank.ts starts
one of these and talks to it over stdin/stdout, one JSON object per line:

  request:  {"id": 1, "texts": ["task: search result | query: ...", ...]}
  response: {"id": 1, "dim": 768, "vectors": "<base64 little-endian float32>"}
            {"id": 1, "error": "..."}

The model directory holds tokenizer.json and onnx/text_model_int8.onnx from
https://huggingface.co/knowledgator/OmniDeBERTa-100M-A30M-Embedder (Apache 2.0).
Input is "[CLS] [EMBED] <prompt><text> [SEP]"; the graph's sentence_embedding
output is already L2-normalised.

Needs numpy, onnxruntime and tokenizers.
"""

import base64
import json
import os
import sys

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

MAX_TOKENS = 512
BATCH = 32


def main() -> None:
    model_dir = sys.argv[1]
    tokenizer = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
    tokenizer.enable_truncation(MAX_TOKENS)
    options = ort.SessionOptions()
    options.intra_op_num_threads = int(os.environ.get("MEMORY_EMBED_THREADS", "2"))
    session = ort.InferenceSession(
        os.path.join(model_dir, "onnx", "text_model_int8.onnx"),
        sess_options=options,
        providers=["CPUExecutionProvider"],
    )

    def embed(texts: list[str]) -> np.ndarray:
        out = []
        for start in range(0, len(texts), BATCH):
            encodings = tokenizer.encode_batch(["[EMBED]" + t for t in texts[start : start + BATCH]])
            width = max(len(e.ids) for e in encodings)
            ids = np.zeros((len(encodings), width), np.int64)
            mask = np.zeros_like(ids)
            for i, e in enumerate(encodings):
                ids[i, : len(e.ids)] = e.ids
                mask[i, : len(e.ids)] = 1
            out.append(session.run(["sentence_embedding"], {"input_ids": ids, "attention_mask": mask})[0])
        return np.concatenate(out).astype("<f4")

    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        if not line.strip():
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            vectors = embed([str(t) for t in request["texts"]])
            reply = {
                "id": request_id,
                "dim": int(vectors.shape[1]),
                "vectors": base64.b64encode(vectors.tobytes()).decode("ascii"),
            }
        except Exception as err:  # report and keep serving
            reply = {"id": request_id, "error": f"{type(err).__name__}: {err}"}
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    main()
