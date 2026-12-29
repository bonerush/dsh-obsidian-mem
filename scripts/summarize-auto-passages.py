"""Aggregate a replay without exporting questions, excerpts or identifiers.

For the multi-query benchmarks the unit resampled is a conversation, TIM
world, article or passage, never a question chosen in isolation. The two
translations of one set and two TIM pools stay on separate lines. Repeated
engineering cutoffs are a deterministic stress sweep, not a population.
"""
import argparse
from collections import defaultdict
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path
from random import Random
from statistics import median

REGRESSIONS = (
    "lost", "lost1", "lostSlot", "fullLost", "coverageLost", "dropped",
    "changesOffPath", "noAnswerChanged", "newDanger", "addedLiteral",
    "originalLengthLost", "unsupported", "ambiguousOriginal",
)
PRIMARY = ("dev-en", "dev-zh", "locomo-en", "locomo-zh", "cmrc-dev", "cmrc-trial",
           "tim-world", "tim-pool")
NEGATIVES = ("adversarial-en", "adversarial-zh")
CHALLENGES = ("squad", "bilingual", "news", "reviews", "creative", "holdout")


def require(condition, label):
    if not condition:
        raise ValueError(label)


def read(file):
    with file.open("rb") as stream:
        return json.load(stream)


def percentile(values, fraction):
    s = sorted(values)
    return round(s[round((len(s) - 1) * fraction)], 6)


def interval(rows, arm, name, draws=5000):
    clusters = defaultdict(lambda: [0, 0])
    for row in rows:
        m = row["metrics"][arm]
        if not m["n"]:
            continue
        cell = clusters[row["group"]]
        cell[0] += m["n"]
        cell[1] += m["gained"] - m["lost"]
    data = list(clusters.values())
    result = {"positiveGroups": len(data)}
    # A constant observed difference gives no informative bootstrap bound.
    if len(data) < 2 or all(delta == 0 for _, delta in data):
        return result
    rng = Random(int.from_bytes(sha256(name.encode()).digest()[:8], "big"))
    pp = []
    for _ in range(draws):
        n, delta = 0, 0
        for count, diff in rng.choices(data, k=len(data)):
            n += count
            delta += diff
        pp.append(100 * delta / n)
    result["pairedDelta95pp"] = [percentile(pp, q) for q in (.025, .975)]
    return result


def check_pair(a, b, label):
    for key in REGRESSIONS:
        if key in ("originalLengthLost","newDanger","addedLiteral") and "trap" not in b:
            continue
        require(b[key] == 0, f"{label} failed {key}")
    for key in ("n", "abstain", "trigger", "noAnswerTrigger", "path", "slots", "offPath"):
        require(a[key] == b[key], f"{label} changed {key}")
    for key in ("span", "span1", "full", "correctSlots"):
        require(b[key] >= a[key], f"{label} reduced {key}")
    require(b["span"] - a["span"] == b["gained"], f"{label} gains disagree")
    require(b["chars"] >= a["chars"], f"{label} shortened the original output")


def summarize_set(work, name, neural):
    result = read(work / "results" / f"{name}.json")
    summary, rows = result["summary"], result["rows"]
    base, current = summary["base"], summary["actual"]
    require(result["name"] == name, f"unexpected replay for {name}")
    require(len(rows) == base["n"] + base["abstain"] > 0, f"{name} incomplete")
    require(len({row["id"] for row in rows}) == len(rows), f"duplicate {name} questions")
    for arm in ("actual", "actual140") if "actual140" in summary else ("actual",):
        other = "base140" if arm == "actual140" else "base"
        for row in rows:
            check_pair(row["metrics"][other], row["metrics"][arm], name)
        for choice in (arm, other):
            for key, total in summary[choice].items():
                require(sum(row["metrics"][choice][key] for row in rows) == total,
                        f"{name} inconsistent {choice} summary for {key}")
        check_pair(summary[other], summary[arm], name)
    record = {
        "rows": len(rows), "base": base, "actual": current,
        "fullDisplayHits": [summary[k]["span"] for k in ("base140", "actual140")]
        if "actual140" in summary else [m["originalLengthSpan"] for m in (base, current)],
        "paired": interval(rows, "actual", name),
        "evaluator": result["baseline"]["evaluatorSha256"],
        "input": result.get("meta", result.get("digest")),
        "fingerprint": result.get("fingerprint"),
    }
    if name in PRIMARY:
        for mode in (["local", "semantic"] if neural else ["local"]):
            control = read(work / mode / f"{name}.json")
            require(control["fingerprint"] == result["fingerprint"] and
                    control["summary"]["base"] == base and
                    control["baseline"] == result["baseline"], "unmatched " + mode)
            record[mode] = {k: v for k, v in control["summary"].items() if k != "base"}
            if mode == "semantic":
                record["encoders"] = control["inference"]
    require(record["fullDisplayHits"][1] >= record["fullDisplayHits"][0], "full output loss")
    return record, (result["baseline"], result["actual"])


def engineering(path):
    rows = read(path)
    groups = {r["group"] for r in rows}
    require(len({r["id"] for r in rows}) == len(rows) == 360 and len(groups) == 12,
            "wrong engineering sweep")
    fields = ["n", "abstain", "base", "span", "gained", "changed", "noAnswerTrigger",
              "priorTrap", "trap", "originalLengthBase", "originalLengthSpan", *REGRESSIONS]
    totals = {k: sum(r[k] for r in rows) for k in fields}
    require(totals["n"] == totals["abstain"] == 180, "wrong positive/negative split")
    for row in rows:
        require(all(row[k] == 0 for k in REGRESSIONS), "unsafe engineering change")
        require(row["span"] - row["base"] == row["gained"], "mismatched pair")
        require(row["originalLengthSpan"] >= row["originalLengthBase"], "full evidence lost")
    return {**totals, "groups": len(groups),
            "groupsImproved": len({r["group"] for r in rows if r["gained"]})}


def timing(rows):
    require(abs(sum(1 if row["first"] == 1 else -1 for row in rows)) <= 1, "unbalanced timing")
    a, b = zip(*(row["ms"] for row in rows))
    require(all(isfinite(x) and x >= 0 for x in (*a, *b)), "invalid timings")
    return {"n": len(a), "medianMs": [round(median(x), 5) for x in (a, b)],
            "p95Ms": [percentile(x, 0.95) for x in (a, b)],
            "pairedMedianMs": round(median(y - x for x, y in zip(a, b)), 5)}


def summarize(work, neural=False):
    sets = {}
    identity = None
    for name in (*PRIMARY, *NEGATIVES, *CHALLENGES):
        data, pair = summarize_set(work, name, neural)
        versions = [(r["armLibSha256"], r["node"]) for r in pair]
        if identity is None:
            identity = versions
        require(versions == identity, "mixed library snapshots")
        sets[name] = data
        print(name, data["base"]["span"], data["actual"]["span"], data["actual"]["n"])
    require(any(sets[k]["actual"]["gained"] for k in (*PRIMARY[2:], *CHALLENGES)),
            "no gains outside development")
    sweeps = {key: engineering(work / f"{key}.json") for key in ("settings", "labels")}
    latencies = {k: timing(v) for k, v in read(work / "timing.json").items()}
    for name in ("locomo-en", "locomo-zh", "cmrc-trial"):
        require(sets[name]["rows"] == latencies[name]["n"], "timing sample count")
    doc = {"identity": identity, "checks": list(REGRESSIONS), "draws": 5000,
           "sets": sets, "engineering": sweeps, "warmSqlite": latencies}
    with (work / "metrics.json").open("x", encoding="utf-8") as file:
        json.dump(doc, file, ensure_ascii=False, allow_nan=False, indent=2)
        file.write("\n")
    print("Wrote aggregate metrics.json", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    parser.add_argument("--neural", action="store_true")
    args = parser.parse_args()
    summarize(args.work, args.neural)
