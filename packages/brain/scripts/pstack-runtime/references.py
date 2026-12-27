import fcntl
import hashlib
import multiprocessing
import os
import socket
import stat
import time
import sys
from contextlib import contextmanager
from concurrent.futures import ProcessPoolExecutor
from functools import lru_cache
from pathlib import Path

from accepted_cleanup import missing, require, stamp


def external_roots():
    home = Path.home()
    defaults = [home / item for item in (
        "worktrees", "perfect21", "codex-worktrees", ".claude/worktrees", "research",
        ".local/share", ".local/bin", "bin", "Library/LaunchAgents",
        ".openmausbot/task-workspaces", ".openmausbot/workspaces",
        ".openclaw/workspace", ".openclaw/workspaces", ".openclaw/workspace-sync",
        ".openclaw/workspace-skill-factory",
    )]
    defaults.extend([Path("/Library/LaunchDaemons"), Path("/Library/LaunchAgents")])
    with os.scandir(home) as entries:
        defaults.extend(home / item.name / sub for item in entries
                        if item.name == ".codex" or item.name.startswith(".codex-team")
                        for sub in ("artifacts", "worktrees"))
    roots = {root for root in defaults if not missing(root)}
    extra = os.environ.get("CECELIA_REFERENCE_ROOTS")
    if extra is not None:
        roots.update(map(Path, extra.split(os.pathsep)))
    return roots


def roots_for(trees, path):
    roots = external_roots()
    registered = set()
    for other in trees:
        if missing(other):
            continue
        require(other.resolve(strict=True) == other, "登记路径含别名")
        key = stamp(other)[:2]
        require(key not in registered, "工作树登记别名")
        registered.add(key)
        roots.add(other)
    require(path in trees and stamp(path)[:2] in registered, "候选登记路径失效")
    bindings = {}
    for root in roots:
        require(root.is_absolute(), "引用根须为绝对路径")
        real = root.resolve(strict=True)
        require(real.is_dir(), "引用根不是目录")
        bindings[root] = real, stamp(real)[:2]
    unique = set()
    for root in sorted(set(real for real, _ in bindings.values()), key=lambda p: len(p.parts)):
        if not any(parent in unique and ".git" not in root.relative_to(parent).parts for parent in root.parents):
            unique.add(root)
    return bindings, sorted(unique)


def visitor(registered):
    @lru_cache(maxsize=4096)
    def traverse(entry):
        if entry == entry.parent:
            return entry, frozenset()
        parent, crossed = traverse(entry.parent)
        if parent is None:
            return None, crossed
        if entry.name == "..":
            return parent.parent, crossed
        item = parent / entry.name
        try:
            info = item.lstat()
        except (FileNotFoundError, NotADirectoryError):
            return None, crossed
        if stat.S_ISLNK(info.st_mode):
            resolved, via = traverse(parent / os.readlink(item))
            return resolved, crossed | via
        key = info.st_dev, info.st_ino
        if key in registered:
            crossed = crossed | {key}
        return item, crossed

    return traverse


def scan(args):
    registered, start, shallow = args
    traverse = visitor(registered)
    digest = hashlib.sha256()
    blocked = set()
    pending = [start]
    children = []
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                if entry.is_symlink():
                    link = Path(entry.path)
                    source, owners = traverse(link.parent)
                    require(source == link.parent, "扫描目录已变化")
                    raw = os.readlink(link)
                    resolved, crossed = traverse(source / raw)
                    blocked.update(crossed - owners)
                    digest.update(os.fsencode(repr((entry.path, entry.inode(), raw, resolved, sorted(crossed)))))
                elif entry.name != ".git" and entry.is_dir(follow_symlinks=False):
                    (children if shallow else pending).append(entry.path)
    traverse.cache_clear()
    return digest.digest(), children, blocked


def snapshot(trees, path):
    external = external_roots()
    bindings, roots = roots_for(trees, path)
    registered = frozenset(bindings[root][1] for root in trees if root in bindings)
    traverse = visitor(registered)
    blocked = set()
    for root, (real, _) in bindings.items():
        resolved, crossed = traverse(root)
        require(resolved is not None and resolved.samefile(real), "引用根解析不一致")
        if root in external or len(crossed) > 1:
            blocked.update(crossed)
    traverse.cache_clear()
    digests, jobs = [], []
    for root in roots:
        digest, children, hits = scan((registered, str(root), True))
        digests.append(digest)
        blocked.update(hits)
        jobs.extend((registered, child, False) for child in children)

    def collect(results):
        for digest, _, hits in results:
            digests.append(digest)
            blocked.update(hits)

    if len(jobs) > 64:
        # Linux 的 forkserver 在池关闭后仍引用工作树，独立子进程退出后再核对所有占用。
        with ProcessPoolExecutor(max_workers=4, mp_context=multiprocessing.get_context("spawn")) as pool:
            collect(pool.map(scan, jobs))
    else:
        collect(map(scan, jobs))
    require(external_roots() == external and roots_for(trees, path)[0] == bindings, "引用根已变化")
    return bindings, digests, blocked


def scope(trees, path):
    bindings, _ = roots_for(trees, path)
    identity = (sorted(trees), sorted(external_roots()), sorted(bindings.items()))
    return hashlib.sha256(Path(__file__).read_bytes() + os.fsencode(repr(identity))).digest()


def cohort(trees, path, directory, channel, token):
    try:
        first = snapshot(trees, path)
        # 仅接受复扫开始前已到达的请求，不持久化可复用的放行结果。
        pending = list(directory.glob("request-*"))
        require(snapshot(trees, path) == first and scope(trees, path) == token, "引用扫描后已变化")
    except Exception:
        for request in directory.glob("request-*"):
            try:
                channel.sendto(token + b"unstable", str(request))
            except OSError:
                pass
        raise
    bindings, _, blocked = first
    registered = {bindings[t][1] for t in trees if t in bindings}
    issued = time.monotonic_ns().to_bytes(8, "big")
    for request in pending:
        try:
            _, nonce, dev, ino = request.name.split("-")
            key = int(dev), int(ino)
            if len(nonce) == 32 and key in registered:
                channel.sendto(token + issued + bytes([key in blocked]), str(request))
        except (ValueError, FileNotFoundError, ConnectionRefusedError, BlockingIOError):
            continue
    return blocked


def check(trees, path, state):
    require(state == Path.cwd(), "监督目录不符")
    directory = Path("references")
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "共享扫描目录身份异常")
    token = scope(trees, path)
    key = stamp(path)[:2]
    request = directory / f"request-{os.urandom(16).hex()}-{key[0]}-{key[1]}"
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as channel:
        channel.setblocking(False)
        channel.bind(str(request))
        bound = request.lstat()
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            require(os.path.samestat(info, os.fstat(fd)) and os.path.samestat(info, directory.lstat()),
                    "共享扫描目录变化")
            try:
                response = channel.recv(64)
            except BlockingIOError:
                response = None
            require(response != token + b"unstable", "本批引用检查未通过")
            if (response and len(response) == 41 and response[:32] == token
                    and 0 <= time.monotonic_ns() - int.from_bytes(response[32:40], "big") < 5_000_000_000):
                clear = response[-1] == 0
            else:
                clear = key not in cohort(trees, path, directory, channel, token)
            require(clear and scope(trees, path) == token and stamp(path)[:2] == key,
                    "存在外部引用或扫描范围变化")
        finally:
            os.close(fd)
            if os.path.samestat(bound, request.lstat()):
                request.unlink()


def directory_stamps(roots, limit):
    result = {}
    pending = list(roots)
    while pending:
        if len(result) >= limit:
            return None
        directory = pending.pop()
        result[directory] = stamp(directory)
        with os.scandir(directory) as entries:
            pending.extend(entry.path for entry in entries if entry.name != ".git" and entry.is_dir(follow_symlinks=False))
    return result


@contextmanager
def guard(trees, path):
    bindings, roots = roots_for(trees, path)
    token = scope(trees, path)
    # 小范围直接复核目录时间。大范围使用系统事件，避免并发结单各自重扫。
    before = directory_stamps(roots, 512 if sys.platform == "darwin" else 100000)
    if before is not None:
        def finish():
            require(scope(trees, path) == token and all(stamp(k) == v for k, v in before.items()),
                    "扫描后引用目录变化")
        yield finish
        return
    require(sys.platform == "darwin", "超出本机可监控范围")
    from reference_events import watch
    with watch(roots) as changes:
        def finish():
            require(scope(trees, path) == token, "扫描后引用范围变化")
            registered = frozenset(bindings[root][1] for root in trees if root in bindings)
            target = stamp(path)[:2]
            for _ in range(4):
                current = changes()
                if not current:
                    return
                for item in current:
                    if missing(item):
                        continue
                    if item.is_symlink():
                        _, crossed = visitor(registered)(item)
                        require(target not in crossed, "新外链引用工作树")
                    elif item.is_dir():
                        require(target not in scan((registered, str(item), False))[2], "新目录引用工作树")
            raise RuntimeError("引用持续变化")
        yield finish
