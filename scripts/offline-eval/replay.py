"""仅对已保存的事实评分，不调用模型或业务工具。"""

import argparse
import json
from collections import Counter
from pathlib import Path


def verdict(path, result, reason):
    return {"path": path, "verdict": result, "reason": reason}


def assess(row, index):
    facts = row["facts"]
    if row["outcome"] not in ("failed", "completed"):
        return verdict("unverified", "unknown", row["outcome"])
    if row["outcome"] == "failed":
        if facts.get("count", -1) == 0:
            return verdict("boundary", "fail", "zero_records")
        return verdict("failure", "fail", "failed")
    if not row["actual"] and not row["evidence_count"]:
        return verdict("unverified", "unknown", "missing_proof")
    if not row["expected"] or row["actual"] != row["expected"]:
        return verdict("failure", "fail", "activity_mismatch")
    if not row["evidence_count"] or not facts:
        return verdict("unverified", "unknown", "missing_proof")
    if facts.get("kind") not in ("collection", "scoring"):
        return verdict("unverified", "unknown", "unsupported")
    count = facts.get("count")
    target = facts.get("target") if facts["kind"] == "collection" else 1
    if type(target) is not int or target < 1:
        return verdict("unverified", "unknown", "missing_target")
    if type(count) is not int or count != target:
        return verdict("boundary", "fail", "count_mismatch")
    if (facts.get("batch_match") is not True or facts.get("identity_verified") is not True
            or not facts.get("comment")):
        return verdict("failure", "fail", "identity_mismatch")
    if facts["kind"] == "scoring":
        parent = index.get(facts.get("source"))
        if not parent:
            return verdict("unverified", "unknown", "missing_parent")
        if (parent["facts"].get("kind") != "collection"
                or parent["facts"].get("comment") != facts["comment"]
                or assess(parent, index)["verdict"] != "pass"):
            return verdict("failure", "fail", "handoff_mismatch")
        return verdict("happy", "pass", "verified_handoff")
    if facts.get("source") != row["run"]:
        return verdict("failure", "fail", "wrong_source")
    if facts.get("recovery_from"):
        prior = index.get(facts["recovery_from"])
        if not prior or prior["workflow"] != row["workflow"] or prior["outcome"] != "failed":
            return verdict("unverified", "unknown", "unverified_recovery")
        return verdict("recovery", "pass", "verified_retry")
    return verdict("happy", "pass", "verified_collection")


def grade_all(rows):
    index = {row["run"]: row for row in rows}
    if len(index) != len(rows):
        raise ValueError("重复的运行编号")
    return {key: assess(row, index) for key, row in index.items()}


def compare(expected, current):
    return sorted(key for key in expected.keys() | current.keys() if current.get(key) != expected.get(key))


def summary(grades):
    return {key: dict(Counter(g[key] for g in grades.values()))
            for key in ("path", "verdict", "reason")}


def replay(dataset):
    data = json.loads(dataset.read_text())
    if data["schema"] != 1 or not data["cases"]:
        raise ValueError("需要非空的第一版评测集")
    actual = grade_all(data["cases"])
    changed = compare(data["grades"], actual)
    return dict(summary(actual), changed=changed, regressions=data.get("regressions", []))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="离线复评，默认回放匿名历史和反例，也可传入本机快照")
    parser.add_argument("dataset", nargs="?", type=Path, default=Path(__file__).with_name("history.json"))
    report = replay(parser.parse_args().dataset)
    print(json.dumps(report, ensure_ascii=False))
    raise SystemExit(int(bool(report["changed"] or report["regressions"])))
