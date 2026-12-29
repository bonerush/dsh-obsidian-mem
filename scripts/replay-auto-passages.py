"""Opt-in quote replay. Use only disposable directories and trusted checkouts.

Run from the repository after npm ci. Only "fetch" and "fetch-models" use
the network. "fetch" needs pyarrow==19.0.1 to materialize the translation.
"run" needs just Node and Python 3.10+ when the inputs already exist.
Optional --neural uses the pinned local ONNX models (onnxruntime==1.22.1,
numpy==2.2.6, tokenizers==0.21.4). Raw material stays under the supplied
temporary directories. Only the aggregate metrics.json is intended to travel.

  python3 scripts/replay-auto-passages.py fetch /tmp/private/inputs
  python3 scripts/replay-auto-passages.py verify /tmp/private/inputs
  python3 scripts/replay-auto-passages.py run /tmp/private/inputs /tmp/private/run
"""
import argparse
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
BASE = "e248eb3927f7a4004fd28f1983378cbbf4f9ab49"
PREVIOUS = runpy.run_path(str(HERE / "replay-context.py"))
MODELS = list(PREVIOUS["MODELS"].values())
PUBLIC = ["dev-en", "dev-zh", *PREVIOUS["CORPORA"]]
INPUTS = {
    "dev-v2.0.json": (
        "https://rajpurkar.github.io/SQuAD-explorer/dataset/dev-v2.0.json",
        "80a5225e94905956a6446d296ca1093975c4d3b3260f1d6c8f68bc2ab77182d8"),
    "m2qa.zip": (
        "https://aclanthology.org/attachments/2024.findings-emnlp.365.data.zip",
        "af64d5acb0265b5c62c9143baa10eb73f67e3ab9eba0e9d5637a27999138717e"),
    "chinese-squad2.parquet": (
        "https://huggingface.co/datasets/real-jiakai/chinese-squadv2/resolve/"
        "5ba5df5f19fe63b5a779a17494b51d6a92c4f54b/data/validation-00000-of-00001.parquet",
        "c74c4f811ba6f4e40a69424e40d070bf4773e26f5a006a64993a61aae4984abc"),
}
TRANSLATION = "d21d38e80f38fd4f37b05056539dc29609565a0f0a31f79dea722c5e24f63c27"
PARTS = ["news.json", "product_reviews.json", "creative_writing.json"]


def check(path, expected):
    if sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f"Input has changed: {path.name}")


def acquire(data, download=False, models=False):
    if download:
        PREVIOUS["fetch"](data, False)
    for path, record in PREVIOUS["inputs"](data):
        PREVIOUS["verify"](path, record)
    if models:
        for path, record in PREVIOUS["inputs"](data, models=True):
            PREVIOUS["verify"](path, record)
    for name, (url, expected) in INPUTS.items():
        file = data / name
        if download and not file.exists():
            with TemporaryDirectory(dir=data) as tmp:
                temp = Path(tmp) / "download"
                subprocess.run(["curl", "-q", "-fsSL", "--proto", "=https", "--retry", "2",
                                "--max-time", "600", "--output", str(temp), url], check=True)
                check(temp, expected)
                with file.open("xb") as dest:
                    dest.write(temp.read_bytes())
        check(file, expected)
    with ZipFile(data / "m2qa.zip") as archive:
        for name in PARTS:
            dest = data / name
            content = archive.read("M2QA_data/chinese/" + name)
            if download and not dest.exists():
                with dest.open("xb") as file:
                    file.write(content)
            if dest.read_bytes() != content:
                raise ValueError(f"Unexpected M2QA bytes for {name}")
    if download and not (data / "zh-squad.json").exists():
        subprocess.run([sys.executable, "-B", str(HERE / "bench-auto-zh.py"), str(data)],
                       cwd=ROOT, check=True)
    check(data / "zh-squad.json", TRANSLATION)
    print("Verified public inputs", flush=True)


def snapshot(destination, baseline):
    destination.mkdir(mode=0o700)
    if baseline:
        command = ["git", "archive", BASE, "lib", "package.json"]
        raw = subprocess.check_output(command, cwd=ROOT)
        with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
            for member in archive:
                if member.isdir():
                    continue
                path = destination / member.name
                if not member.isfile() or not path.resolve().is_relative_to(destination):
                    raise ValueError("Unexpected entry in baseline")
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as dest:
                    shutil.copyfileobj(archive.extractfile(member), dest)
    else:
        shutil.copytree(ROOT / "lib", destination / "lib")
        shutil.copyfile(ROOT / "package.json", destination / "package.json")
    (destination / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)


def node(script, *args):
    subprocess.run(["node", str(HERE / f"bench-auto-{script}.mjs"), *map(str, args)],
                   cwd=ROOT, check=True)


def capture(data, checkout, output):
    for group in ("dev", "test", "adversarial"):
        node("passages", "capture", group, data, checkout, output)
    for group in ("public", "holdout"):
        node("stress", "capture", group, data, checkout, output)


def semantic(data, cache, scores):
    manifest = json.loads((HERE / "context-vector-models.json").read_bytes())
    for model in MODELS:
        if scores is None:
            subprocess.run([sys.executable, "-B", str(HERE / "bench-auto-encode.py"),
                            str(data / model), str(cache), *PUBLIC], cwd=ROOT, check=True)
        else:
            for corpus in PUBLIC:
                name = f"{corpus}.{model}.json"
                # Reuse locally generated scores only on the exact original
                # question/window order. The JS evaluator checks them again.
                source = scores / name
                raw = source.read_bytes()
                meta = json.loads(raw)
                expected = json.loads((cache / f"{corpus}.json").read_bytes())["fingerprint"]
                if (meta["fingerprint"] != expected or meta["model"] != model
                        or meta["files"] != manifest[model]):
                    raise ValueError(f"Score cache mismatch: {name}")
                with (cache / name).open("xb") as dest:
                    dest.write(raw)


def measure(data, output, baseline, current, neural, scores=None):
    frozen, live, scored = (output / k for k in ("base", "live", "results"))
    for group in ("dev", "test", "adversarial"):
        node("passages", "actual", group, data, frozen, scored, live)
    for group in ("public", "holdout"):
        node("stress", "actual", group, data, frozen, scored, live)
    for family in ("settings", "labels"):
        node("work-notes", output / f"{family}.json", baseline, current, family)
    node("passages", "time", data, baseline, current, output / "timing.json")
    if neural:
        semantic(data, frozen, scores)
    for mode in (["local", "semantic"] if neural else ["local"]):
        for split in ("dev", "test"):
            node("passages", "trial", mode, split, data, frozen, output / mode)
    report = runpy.run_path(str(HERE / "summarize-auto-passages.py"))
    report["summarize"](output, neural)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["fetch", "fetch-models", "verify", "run"])
    parser.add_argument("inputs", type=Path)
    parser.add_argument("output", type=Path, nargs="?")
    parser.add_argument("--neural", action="store_true")
    parser.add_argument("--scores", type=Path, help="trusted local ONNX score cache to reuse")
    args = parser.parse_args()
    data = args.inputs.resolve()
    if args.mode == "run" and not args.output:
        parser.error("Supply a fresh output directory")
    if args.mode != "run" and args.output:
        parser.error("No output directory for this operation")
    if args.scores and (args.mode != "run" or not args.neural):
        parser.error("--scores requires run --neural")
    if data.is_relative_to(ROOT) or (args.output and args.output.resolve().is_relative_to(ROOT)):
        parser.error("Use disposable input and output directories outside this checkout")
    with TemporaryDirectory(prefix="memory-quote-study-") as temp:
        home = Path(temp).resolve()
        os.umask(0o077)
        os.environ.update(HOME=temp, USERPROFILE=temp, DSH_HOME=str(home / "dsh"),
                          CODEX_HOME=str(home / "codex"), GIT_CONFIG_NOSYSTEM="1")
        for key in list(os.environ):
            if key.startswith("OBSIDIAN_MEM_") or key in {"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"}:
                del os.environ[key]
        if args.mode == "fetch-models":
            PREVIOUS["fetch"](data, True)
            return
        acquire(data, args.mode == "fetch", args.neural)
        if args.mode != "run":
            return
        output = args.output.resolve()
        output.mkdir(mode=0o700, parents=True)
        baseline, current = home / "old", home / "new"
        snapshot(baseline, True)
        snapshot(current, False)
        capture(data, baseline, output / "base")
        capture(data, current, output / "live")
        measure(data, output, baseline, current, args.neural, args.scores)


if __name__ == "__main__":
    main()
