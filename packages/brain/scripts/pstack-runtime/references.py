import hashlib
import os
import stat
from concurrent.futures import ProcessPoolExecutor
from functools import lru_cache
from pathlib import Path

from accepted_cleanup import destinations, missing, require, stamp


def roots_for(trees, path):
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
    extra = os.environ.get("CECELIA_REFERENCE_ROOTS")
    roots = [root for root in defaults if not missing(root)]
    if extra is not None:
        roots.extend(map(Path, extra.split(os.pathsep)))
    target = stamp(path)[:2]
    registered = set()
    for other in trees:
        if missing(other):
            continue
        require(other.resolve(strict=True) == other, "登记路径含别名")
        key, *parents = destinations(other)
        require(key not in registered and target not in parents, "工作树登记重叠")
        registered.add(key)
        roots.append(other)
    require(registered.isdisjoint(tuple(destinations(path))[1:]), "工作树登记重叠")
    bindings = {}
    for root in roots:
        require(root.is_absolute(), "引用根须为绝对路径")
        real = root.resolve(strict=True)
        require(real.is_dir() and (root == path or target not in destinations(real)), "工作树内存在引用根")
        bindings[root] = real, stamp(real)[:2]
    unique = set()
    for root in sorted(set(real for real, _ in bindings.values()), key=lambda p: len(p.parts)):
        if not any(parent in unique and ".git" not in root.relative_to(parent).parts for parent in root.parents):
            unique.add(root)
    return bindings, sorted(unique)


def visitor(tree):
    @lru_cache(maxsize=4096)
    def traverse(entry):
        if entry == entry.parent:
            return entry
        parent = traverse(entry.parent)
        if entry.name == "..":
            return parent.parent
        item = parent / entry.name
        info = item.lstat()
        require((info.st_dev, info.st_ino) != tree, "外部引用路径经过工作树")
        if stat.S_ISLNK(info.st_mode):
            return traverse(parent / os.readlink(item))
        return item

    return traverse


def scan(args):
    tree, start, shallow = args
    traverse = visitor(tree)
    digest = hashlib.sha256()
    pending = [start]
    children = []
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                if entry.is_symlink():
                    link = Path(entry.path)
                    raw = os.readlink(link)
                    try:
                        resolved = traverse(link.parent / raw)
                    except (FileNotFoundError, NotADirectoryError):
                        resolved = None
                    digest.update(os.fsencode(repr((entry.path, entry.inode(), raw, resolved))))
                elif entry.name != ".git" and entry.is_dir(follow_symlinks=False):
                    if entry.inode() == tree[1] and stamp(entry.path)[:2] == tree:
                        continue
                    (children if shallow else pending).append(entry.path)
    traverse.cache_clear()
    return digest.digest(), children


def snapshot(trees, path):
    bindings, roots = roots_for(trees, path)
    tree = stamp(path)[:2]
    traverse = visitor(tree)
    for root in bindings:
        if root != path:
            traverse(root)
    traverse.cache_clear()
    digests, jobs = [], []
    for root in roots:
        digest, children = scan((tree, str(root), True))
        digests.append(digest)
        jobs.extend((tree, child, False) for child in children)
    if len(jobs) > 64:
        with ProcessPoolExecutor(max_workers=4) as pool:
            digests.extend(digest for digest, _ in pool.map(scan, jobs))
    else:
        digests.extend(scan(job)[0] for job in jobs)
    require(roots_for(trees, path)[0] == bindings, "引用根已变化")
    return bindings, digests
