"""Offline, fixed-weight CPU inference for bench-context-vectors.mjs only.

No network clients, model-specific code, model download or plugin dependencies.
The caller passes an ephemeral JSON array of public windows and search queries.
"""
from hashlib import sha256
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

MANIFEST = Path(__file__).with_name("context-vector-models.json")


def verified_bytes(root, record):
    """The untrusted model directory must provide the pinned data files."""
    path = root / record["path"]
    if path.stat().st_size != record["size"]:
        raise ValueError(f"Wrong size for {path.name}")
    data = path.read_bytes()
    if sha256(data).hexdigest() != record["sha256"]:
        raise ValueError(f"Wrong digest for {path.name}")
    return data


def encode(texts, tokenizer, model, e5, query):
    """Use each model's retrieval prompts, pooling and L2 normalization."""
    prefix = ("query: " if query else "passage: ") if e5 else (
        "为这个句子生成表示以用于检索相关文章：" if query else ""
    )
    result = []
    for start in range(0, len(texts), 16):
        enc = tokenizer.encode_batch([prefix + t for t in texts[start:start + 16]])
        mask = np.asarray([e.attention_mask for e in enc], dtype=np.int64)
        inputs = {
            "attention_mask": mask,
            "input_ids": np.asarray([e.ids for e in enc], dtype=np.int64),
            "token_type_ids": np.zeros_like(mask),
        }
        states = model.run(["last_hidden_state"], inputs)[0]
        if e5:
            weights = mask[:, :, None].astype(np.float32)
            pooled = (states * weights).sum(axis=1) / weights.sum(axis=1)
        else:
            pooled = states[:, 0]
        result.append(pooled / np.maximum(np.linalg.norm(pooled, axis=1, keepdims=True), 1e-12))
    return np.concatenate(result, axis=0)


def compare(rows, model_dir):
    """Score the best window per document in the same conversation pool."""
    manifest = json.loads(MANIFEST.read_text())
    name = model_dir.name
    files = manifest[name]
    start = perf_counter()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(
        verified_bytes(model_dir, files[0]), options, providers=["CPUExecutionProvider"]
    )
    tokenizer = Tokenizer.from_str(verified_bytes(model_dir, files[1]).decode())
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id("<pad>") or 0)
    tokenizer.enable_truncation(max_length=512)
    e5 = name == "multilingual-e5-small"
    init = perf_counter() - start
    output = []
    docs_time, query_time, search_time = 0, 0, 0
    for batch in rows:
        start = perf_counter()
        docs = encode(batch["windows"], tokenizer, session, e5, False)
        split = perf_counter()
        questions = encode(batch["queries"], tokenizer, session, e5, True)
        lookup = perf_counter()
        docs_time += split - start
        query_time += lookup - split
        ranked = []
        owners = batch["owners"]
        for offset in range(0, len(questions), 128):
            scores = questions[offset:offset + 128] @ docs.T
            if not np.isfinite(scores).all():
                raise ValueError("Non-finite similarity")
            for score in scores:
                seen = set()
                matches = []
                for i in np.argsort(-score, kind="stable"):
                    doc_id = owners[i]
                    if doc_id not in seen:
                        seen.add(doc_id)
                        matches.append(int(i))
                        if len(matches) == 12:
                            break
                ranked.append(matches)
        search_time += perf_counter() - lookup
        output.append(ranked)
    return {
        "model": name, "files": files, "ranks": output,
        "versions": {"ort": ort.__version__, "numpy": np.__version__},
        "seconds": {"load": init, "index": docs_time, "query": query_time, "rank": search_time},
    }


if __name__ == "__main__":
    root, source, output_path = map(Path, sys.argv[1:])
    result = compare(json.loads(source.read_text()), root)
    with output_path.open("x", encoding="utf-8") as handle:
        json.dump(result, handle, allow_nan=False)
