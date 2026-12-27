"""仅移除已验收的受管工作树。任何证据不全都保留现场。"""

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from contextlib import contextmanager
from pathlib import Path
from uuid import UUID

REPO = "perfectuser21/cecelia"
ENV = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
ENV.update(GH_HOST="github.com", GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1")


class Protect(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Protect(reason)


def run(*args):
    proc = subprocess.run(args, env=ENV, capture_output=True, timeout=30)
    require(proc.returncode == 0 and not proc.stderr, f"{args[0]} 查询或执行失败")
    return os.fsdecode(proc.stdout)


def git(root, *args):
    return run("git", "-C", root, "-c", "core.fsmonitor=false", *args)


def registered(root):
    raw = git(root, "worktree", "list", "--porcelain", "-z")
    require(raw.endswith("\0\0"), "Git 工作树列表不完整")
    trees = {}
    for block in raw[:-2].split("\0\0"):
        fields = {}
        for line in block.split("\0"):
            key, _, value = line.partition(" ")
            fields[key] = value
        path = Path(fields.pop("worktree"))
        require(path.is_absolute() and path not in trees, "Git 工作树路径异常")
        trees[path] = fields
    return trees


def task_id(path, branch):
    marker = path / f".dev-mode.{branch}"
    owner = os.getenv("CLEANUP_TASK_ID")
    if os.path.lexists(marker):
        require(not marker.is_symlink() and marker.is_file(), "原单标记异常")
        lines = marker.read_text().splitlines()
        require(lines and lines[0] == "dev", "原单标记格式未知")
        fields = {}
        for line in lines[1:]:
            name, sep, value = line.partition(": ")
            require(sep and name in {"branch", "task_id", "started", "session_id"}
                    and name not in fields, "开发标记存在保留项或字段异常")
            fields[name] = value
        require(fields.get("branch") == branch, "开发标记分支不符")
        require(owner is None or owner == fields.get("task_id"), "指定原单与标记不符")
        owner = fields.get("task_id")
    require(owner and str(UUID(owner)) == owner, "缺少原单")
    return owner


def accepted(owner, branch, head):
    task = json.loads(run("curl", "-q", "-fsS", "--noproxy", "*",
                          f"http://localhost:5221/api/brain/tasks/{owner}"))
    require(task["id"] == owner and task["status"] == "completed", "原单未完成")
    payload, result = task["payload"], task["result"]
    require(payload["repo"] == "cecelia" and payload["branch"] == branch, "原单归属不符")
    candidate, terminal = result["ship_candidate"], result["ship_terminal"]
    handoff = result["handoff"]
    require(handoff["task_id"] == owner and handoff["verdict"] == "PASS" and handoff["not_done"] == []
            and terminal["pending_criteria"] == [], "原单验收未通过")
    number = candidate["pr_number"]
    require(type(number) is int and number > 0, "PR 编号异常")
    url = f"https://github.com/{REPO}/pull/{number}"
    require(result["pr_url"] == url and result["merged"] is True
            and result["pr_state"] == terminal["pr_state"] == "MERGED"
            and candidate["branch"] == branch, "原单合并信息不符")
    for record in (candidate, terminal):
        require(record["repo"] == REPO and record["task_id"] == owner
                and record["head_sha"] == head and record["pr_url"] == url
                and record["pr_number"] == number, "交付记录与工作树不符")

    pr = json.loads(run("gh", "api", f"repos/{REPO}/pulls/{number}"))
    require(pr["number"] == number and pr["html_url"] == url and pr["merged"] is True
            and pr["head"]["repo"]["full_name"] == pr["base"]["repo"]["full_name"] == REPO
            and pr["base"]["ref"] == "main" and pr["head"]["ref"] == branch
            and pr["head"]["sha"] == head and pr["merge_commit_sha"] == terminal["merge_sha"]
            and re.fullmatch("[a-f0-9]{40}", terminal["merge_sha"]), "GitHub 合并信息不符")
    merged = datetime.fromisoformat(pr["merged_at"].replace("Z", "+00:00"))
    grace = int(os.getenv("GRACE_SECONDS", "3600"))
    require((datetime.now(timezone.utc) - merged).total_seconds() >= grace >= 0, "未过合并保护期")
    return url


def clean(path, branch):
    entries = git(path, "ls-files", "-v", "-z")
    require(all(item.startswith("H ") for item in entries.split("\0") if item),
            "索引有隐藏或未合并文件")
    changes = git(path, "status", "--porcelain=v1", "-z", "--untracked-files=all",
                  "--ignored", "--ignore-submodules=none")
    require(changes in ("", f"!! .dev-mode.{branch}\0"), "存在未提交或独有文件")


def no_users(path, admin):
    commands = run("ps", "-axww", "-o", "command=")
    commands = commands.casefold()
    roots = (str(path).casefold(), str(admin).casefold())
    require(commands and all(root not in commands for root in roots), "活动命令引用工作树")
    # 全量快照必须能看到本进程，避免将 lsof 无匹配与检查失败混淆。
    snapshot = run("lsof", "-nP", "-F0pfn")
    own = snapshot.partition(f"p{os.getpid()}\0")[2].split("\np", 1)[0]
    require(f"fcwd\0n{os.getcwd()}\0" in own, "进程快照不完整")
    for field in snapshot.split("\0"):
        if field.startswith("n/"):
            name = field[1:].casefold()
            for root in roots:
                require(name != root and not name.startswith(f"{root}/"), "存在活动进程")


def check_ancestors(link, target):
    for ancestor in (link, *link.parents):
        try:
            same = os.path.samestat(ancestor.stat(), target)
        except (FileNotFoundError, NotADirectoryError):
            continue
        require(not same, "存在其他工作区引用")


def no_links(directory, target, identity):
    with os.scandir(directory) as entries:
        for entry in entries:
            if entry.path == str(target):
                continue
            if entry.is_symlink():
                check_ancestors(Path(entry.path).resolve(), identity)
            elif entry.name != ".git" and entry.is_dir(follow_symlinks=False):
                no_links(entry.path, target, identity)


def check_saved_heads(path, item):
    commits = set()
    for line in item.read_text().splitlines():
        fields = line.split("\t", 2)
        if item.name == "FETCH_HEAD":
            require(len(fields) == 3 and fields[1] in {"", "not-for-merge"} and fields[2],
                    "抓取记录格式未知")
        else:
            require(len(fields) == 1 and not commits, "ORIG_HEAD 格式未知")
        require(re.fullmatch("[a-f0-9]{40}", fields[0]), "提交格式未知")
        commits.add(fields[0])
    if commits:
        require(not git(path, "rev-list", "--max-count=1", *commits, "--not", "--all"),
                f"{item.name} 存在独有提交")


@contextmanager
def quickcheck_guard(admin):
    lock = admin / "quickcheck-worktree.lock"
    if not os.path.lexists(lock):
        yield
        return
    with os.fdopen(os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Protect("QuickCheck 正在运行")
        require(os.path.samestat(os.fstat(stream.fileno()), lock.stat()), "QuickCheck 锁已变化")
        yield


def check_admin(path, admin):
    # Git 状态干净时仍可能有合并、变基、拣选现场或尚未提交的消息。
    ordinary = {"HEAD", "index", "commondir", "gitdir", "ORIG_HEAD", "COMMIT_EDITMSG", "FETCH_HEAD",
                "config.worktree", "quickcheck-worktree.lock"}
    for item in admin.iterdir():
        require(not item.is_symlink(), "管理目录存在符号链接")
        if item.name == "refs":
            require(not any(item.iterdir()), "存在工作树专属引用")
            continue
        if item.name == "logs":
            require(all(p.name == "HEAD" and not p.is_symlink() and p.is_file()
                        for p in item.iterdir()), "存在工作树专属引用日志")
            continue
        require(item.is_file() and item.name in ordinary, "Git 操作未完成或管理目录有独有文件")
        if item.name == "COMMIT_EDITMSG":
            require(item.read_bytes() == os.fsencode(git(path, "log", "-1", "--format=format:%B")),
                    "提交消息有独有修改")
        elif item.name in {"ORIG_HEAD", "FETCH_HEAD"}:
            check_saved_heads(path, item)
        elif item.name == "quickcheck-worktree.lock":
            require(item.stat().st_size == 0, "QuickCheck 锁含独有数据")
        elif item.name == "config.worktree":
            values = git(path, "config", "--file", str(item), "--null", "--list")
            require(sorted(values.split("\0")) == ["", "core.sparsecheckout\nfalse",
                    "core.sparsecheckoutcone\nfalse", "index.sparse\nfalse"], "工作树存在独有配置")


def validate(main, trees, path, record):
    info, branch = trees[path], record["branch"]
    require(re.fullmatch(r"cp-[A-Za-z0-9._-]+", branch)
            and path == Path.home() / "worktrees" / "cecelia" / branch
            and path.resolve(strict=True) == path, "非受管工作树")
    require(re.fullmatch("[a-f0-9]{40}", info["HEAD"]), "HEAD 异常")
    owner = task_id(path, branch)
    require(record["task_id"] in (None, owner), "工作树归属变化")
    record["task_id"] = owner
    require("locked" not in info and "prunable" not in info, "Git 工作树已锁定或失效")
    origin = git(main, "remote", "get-url", "origin").strip()
    require(origin.removesuffix(".git") in {f"https://github.com/{REPO}",
            f"git@github.com:{REPO}", f"ssh://git@github.com/{REPO}"}, "主仓 origin 不符")
    admin = Path(git(path, "rev-parse", "--absolute-git-dir").rstrip("\n"))
    require(not (path / ".git").is_symlink()
            and admin.parent == main / ".git/worktrees" and admin.resolve(strict=True) == admin
            and (admin / "gitdir").read_text().rstrip("\n") == str(path / ".git")
            and git(path, "rev-parse", "--show-toplevel").rstrip("\n") == str(path)
            and git(path, "symbolic-ref", "HEAD").strip() == info["branch"]
            and git(path, "rev-parse", "HEAD").strip() == info["HEAD"], "工作树注册信息不符")
    require(not any(p.name.startswith(".dev-lock") for p in path.iterdir())
            and not os.path.lexists(main / ".git/refs/heads" / f"{branch}.lock")
            and not any((main / ".cecelia/lights").glob(f"*-{branch}.live")), "存在开发锁或心跳")
    check_admin(path, admin)
    clean(path, branch)
    return admin


def check_workspace_references(trees, path):
    identity = path.stat()
    no_links(path.parent, path, identity)
    for other in trees:
        if other != path and os.path.lexists(other):
            check_ancestors(other.resolve(strict=True), identity)
            check_ancestors(path, other.stat())
            if path.parent not in other.parents:
                no_links(other, path, identity)


def process(main, initial, path, record):
    admin = validate(main, initial, path, record)
    record["pr_url"] = accepted(record["task_id"], record["branch"], initial[path]["HEAD"])
    dry = os.getenv("DRY_RUN", "0")
    require(dry in {"0", "1"}, "DRY_RUN 配置异常")
    lock = Path(os.getenv("CLEANUP_LOCK_DIR", "/tmp/cecelia-cleanup.lock"))
    require(not os.path.lexists(lock), "回收锁已存在")
    trees = registered(main)
    require(trees[path] == initial[path], "候选已变化")
    check_workspace_references(trees, path)
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise Protect("回收锁已存在")
    held = lock.stat()
    try:
        no_users(path, admin)
        with quickcheck_guard(admin):
            require(registered(main) == trees and validate(main, trees, path, record) == admin
                    and os.path.samestat(held, lock.stat()), "移除前复核不符")
            if dry == "1":
                record.update(action="would-remove", reason="验收通过，预览")
                return
            before = shutil.disk_usage(path.parent).free
            git(main, "worktree", "remove", str(path))
            require(not os.path.lexists(path) and path not in registered(main), "移除结果未确认")
            record.update(action="removed", reason="已合并且验收通过",
                          free_bytes_delta=shutil.disk_usage(path.parent).free - before)
    finally:
        if os.path.samestat(held, lock.stat()):
            lock.rmdir()


def main(root):
    trees = registered(root)
    primary = next(iter(trees))
    removed = 0
    for path, info in list(trees.items())[1:]:
        branch = info.get("branch", "").removeprefix("refs/heads/")
        record = dict(path=str(path), branch=branch, head=info.get("HEAD"),
                      task_id=None, action="skip", free_bytes_delta=0)
        try:
            process(primary, trees, path, record)
        except Protect as error:
            record["reason"] = str(error)
        except (OSError, ValueError, KeyError, TypeError, AttributeError,
                RuntimeError, subprocess.SubprocessError) as error:
            record["reason"] = f"证据不可用或操作失败 ({type(error).__name__})"
        removed += record["action"] == "removed"
        print(json.dumps(record, ensure_ascii=False), flush=True)
    skipped = len(trees) - 1 - removed
    print(json.dumps(dict(action="summary", message=f"清理完成：移除 {removed} 个，跳过 {skipped} 个"),
                     ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1])
