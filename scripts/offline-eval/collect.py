"""本机定时读取已结束的运行，保留脱敏事实，发布可重复评分的快照。"""

import argparse
import fcntl
import json
import os
from pathlib import Path
import tempfile
from datetime import datetime, timezone

from extract import extract
from lead_evidence import observe
from replay import grade_all, summary


def publish(path, value):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream, ensure_ascii=False, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def collect(root, state):
    root = root.resolve(strict=True)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state.is_symlink() or state.stat().st_uid != os.getuid() or state.stat().st_mode & 0o077:
        raise ValueError("请使用仅当前用户可访问的专用目录")
    with (state / "collector.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return refresh(root, state)


def refresh(root, state):
    dataset = state / "dataset.json"
    previous = json.loads(dataset.read_text()) if dataset.exists() else {"cases": [], "grades": {}}
    cases = {c["run"]: c for c in previous["cases"]}
    invalid = missing = 0
    for directory in root.iterdir():
        if not directory.is_dir() or directory.is_symlink():
            continue
        try:
            case = extract(directory)
        except FileNotFoundError:
            missing += 1
            continue
        except ValueError:
            invalid += 1
            continue
        case["facts"] = observe(directory)
        cases[case["run"]] = case
    rows = sorted(cases.values(), key=lambda c: c["run"])
    grades = grade_all(rows)
    regressions = set(previous.get("regressions", []))
    for key, grade in grades.items():
        if grade["verdict"] == "pass":
            regressions.discard(key)
        elif previous["grades"].get(key, {}).get("verdict") == "pass":
            regressions.add(key)
    report = dict(summary(grades), total=len(rows), invalid=invalid, missing=missing,
                  regressions=len(regressions), checked_at=datetime.now(timezone.utc).isoformat())
    publish(dataset, dict(schema=1, cases=rows, grades=grades, regressions=sorted(regressions)))
    publish(state / "report.json", report)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="只读收集历史运行，输出脱敏快照")
    parser.add_argument("root", type=Path)
    parser.add_argument("state", type=Path)
    args = parser.parse_args()
    result = collect(args.root, args.state)
    print(json.dumps(result, ensure_ascii=False))
    raise SystemExit(int(bool(result["invalid"] or result["regressions"] or not result["total"])))
