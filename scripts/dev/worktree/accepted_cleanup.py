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
        yield None
        return
    with os.fdopen(os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Protect("QuickCheck 正在运行")
        require(os.path.samestat(os.fstat(stream.fileno()), lock.stat()), "QuickCheck 锁已变化")
        yield os.fstat(stream.fileno())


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


def check_locks(main, path, branch):
    require(not any(p.name.startswith(".dev-lock") for p in path.iterdir())
            and not os.path.lexists(main / ".git/refs/heads" / f"{branch}.lock")
            and not any((main / ".cecelia/lights").glob(f"*-{branch}.live")), "存在开发锁或心跳")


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
    check_locks(main, path, branch)
    check_admin(path, admin)
    clean(path, branch)
    return admin


def stamp(directory):
    info = os.lstat(directory)
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns


def missing(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    return False


def destinations(link):
    target = link.resolve()
    for parent in (target, *target.parents):
        try:
            info = parent.stat()
            yield info.st_dev, info.st_ino
        except (FileNotFoundError, NotADirectoryError):
            continue


class ReferenceIndex:
    def __init__(self, trees):
        self.trees = trees.copy()
        self.root = Path.home() / "worktrees" / "cecelia"
        self.directories = {}
        self.links = {}
        self.sources = {}
        self.missing = set()
        self.registered_ids = set()
        self.nested = set()
        self.scans = 0
        self.ready = False

    def scan(self, directory):
        name = str(directory)
        if name in self.directories:
            return
        self.directories[name] = stamp(name)
        with os.scandir(name) as entries:
            for entry in entries:
                if entry.is_symlink():
                    link = Path(entry.path)
                    targets = tuple(destinations(link))
                    self.links[link] = targets
                    for target in targets:
                        self.sources.setdefault(target, set()).add(link)
                elif entry.name != ".git" and entry.is_dir(follow_symlinks=False):
                    self.scan(entry.path)

    def build(self):
        self.scans += 1
        projects = Path.home() / "perfect21"
        roots = [self.root.parent]
        if missing(projects):
            self.missing.add(projects)
        else:
            roots.append(projects)
        if "CECELIA_REFERENCE_ROOTS" in ENV:
            roots.extend(map(Path, ENV["CECELIA_REFERENCE_ROOTS"].split(os.pathsep)))
        for directory in roots:
            require(directory.is_absolute() and directory.resolve(strict=True) == directory,
                    "工作区引用目录异常")
            self.scan(directory)
            self.nested.update(destinations(directory))
        for other in self.trees:
            try:
                resolved = other.resolve(strict=True)
            except FileNotFoundError:
                require(missing(other), "工作树登记路径失效")
                self.missing.add(other)
                continue
            require(resolved == other, "工作树登记路径含别名")
            self.scan(other)
            trail = tuple(destinations(other))
            require(trail and trail[0] not in self.registered_ids, "工作树登记别名")
            self.registered_ids.add(trail[0])
            self.nested.update(trail[1:])
        self.ready = True

    def check(self, path):
        require(self.ready, "批次引用扫描失败")
        target = stamp(path)[:2]
        require(all(path in link.parents for link in self.sources.get(target, ())),
                "存在其他工作区引用")
        require(target not in self.nested and self.registered_ids.isdisjoint(tuple(destinations(path))[1:]),
                "工作树登记重叠")
        require(all(missing(other) for other in self.missing), "缺失的工作区已出现")
        require(all(tuple(destinations(link)) == ids for link, ids in self.links.items()),
                "符号链接指向已变化")
        require(all(stamp(name) == state for name, state in self.directories.items()),
                "引用扫描后目录已变化")

    def removed(self, path):
        del self.trees[path]
        prefix = str(path) + "/"
        self.directories = {name: state for name, state in self.directories.items()
                            if name != str(path) and not name.startswith(prefix)}
        self.links = {link: ids for link, ids in self.links.items() if path not in link.parents}
        # 回收会改变父目录。只接纳本次移除，不能顺带接纳新出现的引用。
        root = str(self.root)
        before = stamp(root)
        require(before[:2] == self.directories[root][:2], "工作树父目录变化")
        with os.scandir(root) as entries:
            for entry in entries:
                if entry.is_symlink():
                    require(Path(entry.path) in self.links, "新增工作树引用")
                elif entry.name != ".git" and entry.is_dir(follow_symlinks=False):
                    require(entry.path in self.directories, "新增工作树目录")
        self.directories[root] = before
        self.ready = True


def process(main, refs, path, record):
    initial = refs.trees
    admin = validate(main, initial, path, record)
    record["pr_url"] = accepted(record["task_id"], record["branch"], initial[path]["HEAD"])
    dry = os.getenv("DRY_RUN", "0")
    require(dry in {"0", "1"}, "DRY_RUN 配置异常")
    lock = Path(os.getenv("CLEANUP_LOCK_DIR", "/tmp/cecelia-cleanup.lock"))
    require(not os.path.lexists(lock), "回收锁已存在")
    trees = registered(main)
    require(trees == initial, "工作树登记已变化")
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise Protect("回收锁已存在")
    held = lock.stat()
    try:
        if not refs.scans:
            refs.build()
        no_users(path, admin)
        with quickcheck_guard(admin) as quickcheck:
            require(registered(main) == trees and validate(main, trees, path, record) == admin,
                    "移除前复核不符")
            refs.check(path)
            check_locks(main, path, record["branch"])
            guard = admin / "quickcheck-worktree.lock"
            require(os.path.samestat(held, lock.lstat()) and (
                not os.path.lexists(guard) if quickcheck is None else os.path.samestat(quickcheck, guard.lstat())
            ), "移除前锁已变化")
            if dry == "1":
                record.update(action="would-remove", reason="验收通过，预览")
                return
            before = shutil.disk_usage(path.parent).free
            refs.ready = False
            git(main, "worktree", "remove", str(path))
            require(not os.path.lexists(path) and path not in registered(main), "移除结果未确认")
            record.update(action="removed", reason="已合并且验收通过",
                          free_bytes_delta=shutil.disk_usage(path.parent).free - before)
            refs.removed(path)
    finally:
        if os.path.samestat(held, lock.stat()):
            lock.rmdir()


def main(root):
    trees = registered(root)
    primary = next(iter(trees))
    refs = ReferenceIndex(trees)
    removed = 0
    for path, info in list(trees.items())[1:]:
        branch = info.get("branch", "").removeprefix("refs/heads/")
        record = dict(path=str(path), branch=branch, head=info.get("HEAD"),
                      task_id=None, action="skip", free_bytes_delta=0)
        try:
            process(primary, refs, path, record)
        except Protect as error:
            record["reason"] = str(error)
        except (OSError, ValueError, KeyError, TypeError, AttributeError,
                RuntimeError, subprocess.SubprocessError) as error:
            record["reason"] = f"证据不可用或操作失败 ({type(error).__name__})"
        removed += record["action"] == "removed"
        print(json.dumps(record, ensure_ascii=False), flush=True)
    skipped = len(trees) - 1 - removed
    print(json.dumps(dict(action="summary", reference_scans=refs.scans, message=f"清理完成：移除 {removed} 个，跳过 {skipped} 个"),
                     ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1])
