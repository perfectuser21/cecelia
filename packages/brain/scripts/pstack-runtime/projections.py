import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
MODULES = tuple(Path(package) / "node_modules" for package in ("", "packages/brain", "apps/api", "apps/dashboard"))
SKILL_ROOTS = (".claude/skills", "packages/workflows/agents", "packages/workflows/skills", "packages/brain/skills")
ENV = {"PATH": "/usr/bin:/bin:/opt/homebrew/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
       "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_ALLOW_PROTOCOL": "file"}


def resource(name):
    if HERE.name == "pstack-runtime" and HERE.parent.name == "scripts":
        return HERE.parents[3] / name
    return HERE / Path(name).name


def dependencies(path, main, stage):
    for relative in MODULES:
        source = main / relative
        if not source.is_dir() or not (path / relative.parent).is_dir():
            continue
        parent = path / relative.parent
        if source.resolve(strict=True) != source or parent.resolve(strict=True) != parent or os.path.lexists(path / relative):
            raise ValueError("依赖来源异常或目标已存在")
        target = stage / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["bash", "-ec", 'source "$1"; link_missing_node_modules "$2" "$3"',
                        "quickcheck", resource("scripts/lib/worktree-node-modules.sh"), source, target],
                       env=ENV, check=True, timeout=30)
        if {item.name: os.readlink(item) for item in target.iterdir()} != {
                item.name: str(item) for item in source.iterdir()}:
            raise ValueError("依赖链接不完整")


def skills(path, stage, source):
    pin = path / ".skills-source.json"
    objects = Path.home() / "perfect21/zenithjoy-skills/.git/objects"
    if not pin.is_file() or pin.is_symlink() or not objects.is_dir():
        return
    for root in SKILL_ROOTS:
        parent = (path / root).parent
        if parent.resolve(strict=True) != parent or not parent.is_dir():
            raise ValueError("技能目录位置异常")
    raw = resource(".skills-source.json").read_bytes()
    if pin.read_bytes() != raw:
        return
    lock = json.loads(raw)
    revision = lock["revision"]
    env = dict(ENV, GIT_ALTERNATE_OBJECT_DIRECTORIES=str(objects))

    def git(*args):
        return subprocess.check_output(["git", "-C", source, *args], env=env, timeout=15)

    source.mkdir()
    git("init", "-q", "--template=")
    try:
        catalog = json.loads(git("cat-file", "blob", revision + ":distribution/catalog.json"))
    except subprocess.CalledProcessError:
        return
    files = catalog["profiles"]["cecelia"]["files"]
    git("update-ref", "--no-deref", "HEAD", revision)
    git("restore", "--source=HEAD", "--worktree", "--", "distribution/skills_source.py",
        "distribution/catalog.json", *(entry["source"] for entry in files))
    loader = source / "distribution/skills_source.py"
    if hashlib.sha256(loader.read_bytes()).hexdigest() != lock["loader_sha256"]:
        raise ValueError("技能加载器与受信发行不符")
    staged_pin = stage / pin.name
    staged_pin.write_bytes(raw)
    subprocess.run([sys.executable, "-I", "-B", loader, "install", "--workspace", stage],
                   env=env, stdout=subprocess.DEVNULL, check=True, timeout=15)
    staged_pin.unlink()


def fingerprint(info, content):
    return [info.st_dev, info.st_ino, info.st_mode, info.st_mtime_ns, info.st_ctime_ns, content]


def create_or_verify_projection(parent, name, source=None):
    info = source.lstat() if source else os.stat(name, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISDIR(info.st_mode):
        if source:
            os.mkdir(name, 0o700, dir_fd=parent)
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            names = sorted(os.listdir(source) if source else os.listdir(fd))
            entries = {key: create_or_verify_projection(fd, key, source / key if source else None) for key in names}
            return fingerprint(os.fstat(fd), entries)
        finally:
            os.close(fd)
    if stat.S_ISLNK(info.st_mode):
        if source:
            target = os.readlink(source)
            os.symlink(target, name, dir_fd=parent)
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        else:
            target = os.readlink(name, dir_fd=parent)
        return fingerprint(info, target)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("投影文件类型异常")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL if source else os.O_RDONLY | os.O_NONBLOCK
    fd = os.open(name, flags | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    with os.fdopen(fd, "wb" if source else "rb") as stream:
        if source:
            data = source.read_bytes()
            stream.write(data)
            stream.flush()
            os.fchmod(fd, stat.S_IMODE(info.st_mode))
        else:
            hasher = hashlib.sha256()
            for block in iter(lambda: stream.read(65536), b""):
                hasher.update(block)
            return fingerprint(os.fstat(fd), hasher.hexdigest())
        return fingerprint(os.fstat(fd), hashlib.sha256(data).hexdigest())


def digest(snapshot):
    return hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()


def create(path, main):
    manifest = {}

    def publish(parent, directory, relative):
        for item in directory.iterdir():
            key = relative / item.name
            if item.is_dir() and not item.is_symlink() and key not in MODULES and os.path.lexists(path / key):
                fd = os.open(item.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                try:
                    publish(fd, item, key)
                finally:
                    os.close(fd)
            else:
                manifest[str(key)] = digest(create_or_verify_projection(parent, item.name, item))

    with TemporaryDirectory() as tmp:
        stage = Path(tmp) / "stage"
        stage.mkdir()
        dependencies(path, main, stage)
        skills(path, stage, Path(tmp) / "source")
        root = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            publish(root, stage, Path())
        finally:
            os.close(root)
    verify(path, manifest)
    return manifest


def verify(path, manifest):
    has_skills = ".skills-source-state.json" in manifest
    if has_skills:
        pin = path / ".skills-source.json"
        if pin.is_symlink() or not pin.is_file() or pin.read_bytes() != resource(pin.name).read_bytes():
            raise ValueError("技能发行已变化")
    roots = []
    for name, expected in manifest.items():
        key = Path(name)
        parent = path / key.parent
        skill = has_skills and (name == ".skills-source-state.json" or any(
            key.is_relative_to(root) for root in SKILL_ROOTS))
        if (not skill and key not in MODULES) or ".." in key.parts or parent.resolve(strict=True) != parent:
            raise ValueError("投影位置异常")
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if digest(create_or_verify_projection(fd, key.name)) != expected:
                raise ValueError("投影内容或身份变化")
        finally:
            os.close(fd)
        roots.append(key)
    return roots
