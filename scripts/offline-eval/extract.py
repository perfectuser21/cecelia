"""只读提取单次运行的匿名评测记录。"""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
from uuid import UUID


MAX_BYTES = 4 * 1024 * 1024


def _load(directory, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(name, flags, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise ValueError("运行文件类型或大小不合规")
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("运行文件过大")
    return json.loads(data.decode("utf-8"))


def _text(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("缺少有效字符串")
    return value


def _digest(value):
    return hashlib.sha256(_text(value).encode("utf-8")).hexdigest()


def _items(value):
    if not isinstance(value, list):
        raise ValueError("缺少有效列表")
    return value


def _record(name, run, result):
    # 旧报告只有顶层状态，receipts 和 business_pass 不代表可核实的活动交付。
    flow = result.get("workflow_result", result)
    if flow is result and result["status"] not in ("needs_review", "completed", "failed"):
        raise ValueError("缺少工作流结果")
    version = run["definition_sha256"]
    task = _text(run["task_id"])
    if (str(UUID(name)) != name or not re.fullmatch("[0-9a-f]{64}", version)
            or result["definition_sha256"] != version
            or any(item["run_id"] != name or item["task_id"] != task
                   for item in (run, result, flow))):
        raise ValueError("运行、任务或版本不匹配")

    contract = run["contract"]
    activities = _items(contract["activities"])
    if not activities:
        raise ValueError("缺少活动定义")
    status = _text(flow["status"])
    details = {} if flow is result else flow
    return {
        "run": _digest(name),
        "workflow": _digest(contract["workflow"]),
        "version": version,
        "expected": [_digest(a["key"]) for a in activities],
        "actual": [_digest(d["activity_key"]) for d in _items(details.get("deliveries", []))],
        "outcome": status if status in ("completed", "failed", "needs_review") else "other",
        "evidence_count": len(_items(details.get("evidence", []))),
    }


def extract(run_dir: Path) -> dict:
    """缺文件抛 FileNotFoundError，其他无效输入抛 ValueError。"""
    try:
        directory = os.open(run_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            manifest = _load(directory, "manifest.json")
            result = _load(directory, "result.json")
        finally:
            os.close(directory)
        return _record(run_dir.name, manifest["run"], result)
    except FileNotFoundError:
        raise
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError) as exc:
        raise ValueError("运行文件无效或身份不匹配") from exc
