"""Optional replay of the public-input experiments. Python 3.10+ and Node.

No user vault. Only the explicit 'fetch' and 'fetch-models' commands use
the network. The same input directory works on an offline machine.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CORPORA = {
    "cmrc-trial": "cmrc2018_trial.json",
    "locomo-zh": "locomo10_zh.json",
    "locomo-en": "locomo10.json",
    "cmrc-dev": "cmrc2018_dev.json",
    "tim-world": ".",
    "tim-pool": ".",
}
MODELS = {"bge": "bge-small-zh-v1.5", "e5": "multilingual-e5-small"}


def inputs(directory, *, models=False):
    if models:
        manifest = json.loads((HERE / "context-vector-models.json").read_bytes())
        for name, files in manifest.items():
            for record in files:
                yield directory / name / record["path"], record
    else:
        manifest = json.loads((HERE / "context-evidence-sources.json").read_bytes())
        for name, record in manifest.items():
            yield directory / name, record


def verify(path, record):
    if path.stat().st_size != record["size"]:
        raise ValueError(f"Unexpected size for {path.name}")
    with path.open("rb") as file:
        digest = hashlib.sha256()
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    if digest.hexdigest() != record["sha256"]:
        raise ValueError(f"Unexpected SHA-256 for {path.name}")


def fetch(directory, models):
    for path, record in inputs(directory, models=models):
        if not path.exists():
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with TemporaryDirectory(dir=path.parent) as folder:
                pending = Path(folder) / "download"
                subprocess.run(
                    ["curl", "-q", "-fsSL", "--proto", "=https", "--retry", "2",
                     "--max-time", "600", "--output", str(pending), record["url"]],
                    check=True,
                )
                verify(pending, record)
                # A simultaneous run cannot replace an already verified copy.
                with pending.open("rb") as src, path.open("xb") as dest:
                    shutil.copyfileobj(src, dest)
        verify(path, record)
        print("Verified", path.relative_to(directory), flush=True)


def run_node(script, *args):
    return subprocess.run(
        ["node", str(HERE / script), *map(str, args)],
        cwd=ROOT, check=True, stdout=subprocess.PIPE,
    ).stdout


def scale_pair(output):
    # Disable one scanner option in a disposable copy. The original checkout
    # and the actual user-facing settings never expose this experimental arm.
    with TemporaryDirectory(prefix="mem-scale-control-") as scratch:
        root = Path(scratch)
        shutil.copytree(ROOT / "lib", root / "lib")
        for name in ("adapters", "codex", "scripts"):
            (root / name).mkdir()
            if name != "scripts":
                for file in (ROOT / name).glob("*.mjs"):
                    shutil.copy2(file, root / name)
        for name in ("bench-context-scale.mjs", "bench-identity.mjs"):
            shutil.copy2(HERE / name, root / "scripts")
        shutil.copy2(ROOT / "package.json", root)
        (root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
        target = root / "lib" / "services.js"
        code = target.read_text(encoding="utf-8")
        before = "        contextScan,\n        vaultRoot:"
        if code.count(before) != 1:
            raise ValueError("Scanner construction changed, recheck control")
        target.write_text(code.replace(before, before.replace("contextScan,", "contextScan: false,")),
                          encoding="utf-8")
        for label, script in [("control", root / "scripts"), ("ready", HERE)]:
            with (output / f"scale-{label}.jsonl").open("xb") as file:
                file.write(run_node(script / "bench-context-scale.mjs"))
            print("Completed scale", label, flush=True)


def replay(mode, data, output):
    output.mkdir(mode=0o700)
    if mode == "scale":
        return scale_pair(output)
    for path, record in inputs(data):
        verify(path, record)
    for name, filename in CORPORA.items():
        if mode == "bge" and name in {"cmrc-dev", "locomo-en"}:
            continue
        key = f"{name}-{mode}"
        report = output / (key + ".json")
        benchmark = "evidence"
        extra = []
        if mode in MODELS:
            benchmark = "vectors"
            extra = [data / MODELS[mode], sys.executable]
            if mode == "e5":
                extra.append("--quotes")
        elif mode == "neighbors":
            benchmark = mode
        elif mode == "variants":
            extra.append("--variants")
        summary = run_node(f"bench-context-{benchmark}.mjs", name, data / filename,
                           report, *extra)
        for arm in range(1, len(json.loads(summary))):
            with (output / f"{key}-arm{arm}.json").open("xb") as file:
                file.write(run_node("summarize-evidence.mjs", report, 0, arm))
        print("Completed", key, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["fetch", "fetch-models", "verify", "evidence",
                                          "variants", "neighbors", "scale", *MODELS])
    parser.add_argument("inputs", type=Path, help="temporary public inputs and model directory")
    parser.add_argument("output", type=Path, nargs="?", help="fresh output directory for a replay")
    args = parser.parse_args()
    data = args.inputs.absolute()
    if args.mode in {"fetch", "fetch-models", "verify"}:
        if args.output:
            parser.error("No output directory required for this operation")
        if args.mode == "verify":
            for path, record in inputs(data):
                verify(path, record)
                print("Verified", path.name)
        else:
            fetch(data, args.mode == "fetch-models")
        return
    if not args.output:
        parser.error("Supply a fresh output directory")
    with TemporaryDirectory(prefix="mem-context-profile-") as home:
        os.environ.update(HOME=home, USERPROFILE=home, DSH_HOME=str(Path(home) / "dsh"),
                          CODEX_HOME=str(Path(home) / "codex"), GIT_CONFIG_NOSYSTEM="1")
        for name in list(os.environ):
            if name.startswith("OBSIDIAN_MEM_") or name in {"GIT_DIR", "GIT_WORK_TREE"}:
                del os.environ[name]
        replay(args.mode, data, args.output.absolute())


if __name__ == "__main__":
    main()
