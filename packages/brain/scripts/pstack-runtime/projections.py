import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
SKILL_ROOTS = (".claude/skills", "packages/workflows/agents", "packages/workflows/skills", "packages/brain/skills")
ENV = {"PATH": "/usr/bin:/bin:/opt/homebrew/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
       "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_ALLOW_PROTOCOL": "file"}


def resource(name):
    if HERE.name == "pstack-runtime" and HERE.parent.name == "scripts":
        return HERE.parents[3] / name
    return HERE / Path(name).name


def dependency_inputs(path):
    lock = path / "package-lock.json"
    if not os.path.lexists(lock):
        return {}
    if not lock.is_file() or lock.is_symlink():
        raise ValueError("锁文件异常")
    files = {lock.name: lock.read_bytes()}
    packages = json.loads(files[lock.name])["packages"]
    if "" not in packages:
        raise ValueError("缺少根清单")
    for name, package in packages.items():
        if "node_modules" in name.split("/"):
            if package.get("link"):
                target = package["resolved"]
                if target not in packages or not re.fullmatch(r"(apps|packages)/[\w-]+", target):
                    raise ValueError("工作区链接越界")
            elif not package.get("integrity") or not package["resolved"].startswith("https://registry.npmjs.org/"):
                raise ValueError("依赖来源或完整性无法核实")
            continue
        if name and not re.fullmatch(r"(apps|packages)/[\w-]+", name):
            raise ValueError("锁文件工作区异常")
        item = path / name / "package.json"
        if item.resolve(strict=True) != item or not item.is_file():
            raise ValueError("工作区清单位置异常")
        files[str(item.relative_to(path))] = item.read_bytes()
    return files


def verify_inputs(path, base, inputs):
    if not re.fullmatch("[a-f0-9]{40}", base):
        raise ValueError("依赖基线无效")
    for name, expected in inputs.items():
        data = subprocess.check_output(["git", "-C", path, "cat-file", "blob", f"{base}:{name}"],
                                       env=ENV, timeout=15)
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError("投影输入与初始提交不符")


def dependencies(path, base, stage, scratch):
    files = dependency_inputs(path)
    if not files:
        return {}
    inputs = {key: hashlib.sha256(value).hexdigest() for key, value in files.items()}
    verify_inputs(path, base, inputs)
    for name, data in files.items():
        target = scratch / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(data)
    env = dict(ENV, PATH=os.environ["PATH"], HOME=str(Path.home()), NPM_CONFIG_USERCONFIG=os.devnull)
    subprocess.run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
                   cwd=scratch, env=env, check=True, stdout=subprocess.DEVNULL, timeout=50)
    for workspace in {Path(name).parent for name in files}:
        relative = workspace / "node_modules"
        source = scratch / relative
        if not source.exists():
            continue
        if os.path.lexists(path / relative) or source.is_symlink() or not source.is_dir():
            raise ValueError("依赖目录异常或目标已存在")
        dest = stage / relative
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        source.rename(dest)
    return inputs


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


def capture(parent, name):
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISDIR(info.st_mode):
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            entries = {key: capture(fd, key) for key in os.listdir(fd)}
            return fingerprint(os.fstat(fd), entries)
        finally:
            os.close(fd)
    if stat.S_ISLNK(info.st_mode):
        return fingerprint(info, os.readlink(name, dir_fd=parent))
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("投影文件类型异常")
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        hasher = hashlib.sha256()
        for block in iter(lambda: stream.read(65536), b""):
            hasher.update(block)
        return fingerprint(os.fstat(fd), hasher.hexdigest())


def publish_exclusive(parent, item):
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        move, rename_excl = libc.renameatx_np, 0x00000004
    elif sys.platform == "linux":
        move, rename_excl = libc.renameat2, 1
    else:
        raise ValueError("系统不支持独占投影")
    fd = os.open(item.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        frozen = capture(fd, item.name)
        name = os.fsencode(item.name)
        if move(fd, name, parent, name, rename_excl):
            raise OSError(ctypes.get_errno(), "投影独占发布失败")
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if fingerprint(current, None)[:4] != frozen[:4]:
            raise ValueError("发布期间投影发生变化")
        frozen[4] = current.st_ctime_ns
        return [str(frozen[4]), digest(frozen)]
    finally:
        os.close(fd)


def digest(snapshot):
    return hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()


def create(path, base):
    manifest = {}

    def publish(parent, directory, relative):
        for item in directory.iterdir():
            key = relative / item.name
            if item.is_dir() and not item.is_symlink() and key.name != "node_modules" and os.path.lexists(path / key):
                fd = os.open(item.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                try:
                    publish(fd, item, key)
                finally:
                    os.close(fd)
            else:
                manifest[str(key)] = publish_exclusive(parent, item)

    with TemporaryDirectory() as tmp:
        stage = Path(tmp) / "stage"
        stage.mkdir()
        # QuickCheck 自带隔离安装。只有显式需要本地依赖的开发任务才创建可核验副本。
        inputs = dependencies(path, base, stage, Path(tmp) / "install") if os.getenv("CECELIA_PROJECT_DEPS") == "1" else {}
        skills(path, stage, Path(tmp) / "source")
        root = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            publish(root, stage, Path())
        finally:
            os.close(root)
    result = dict(base=base, inputs=inputs, entries=manifest)
    verify(path, result)
    return result


def verified_roots(path, snapshot, archived):
    inputs, manifest = snapshot["inputs"], snapshot["entries"]
    if not archived:
        verify_inputs(path, snapshot["base"], inputs)
    has_skills = ".skills-source-state.json" in manifest
    if has_skills and not archived:
        pin = path / ".skills-source.json"
        if pin.is_symlink() or not pin.is_file() or pin.read_bytes() != resource(pin.name).read_bytes():
            raise ValueError("技能发行已变化")
    roots = {}
    for name, (ctime, expected) in manifest.items():
        key = Path(name)
        parent = path / key.parent
        skill = has_skills and (name == ".skills-source-state.json" or any(
            key.is_relative_to(root) for root in SKILL_ROOTS))
        module = key.name == "node_modules" and str(key.parent / "package.json") in inputs
        if key.is_absolute() or (not skill and not module) or ".." in key.parts or parent.resolve(strict=True) != parent:
            raise ValueError("投影位置异常")
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            current = capture(fd, key.name)
            moved_at = current[4]
            if archived:
                current[4] = int(ctime)
            if digest(current) != expected:
                raise ValueError("投影内容或身份变化")
            current[4] = moved_at
        finally:
            os.close(fd)
        roots[key] = current
    return roots


def verify(path, snapshot, archived=False):
    return list(verified_roots(path, snapshot, archived))


def remove_verified(parent, name, expected):
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if fingerprint(info, None)[:5] != expected[:5]:
        raise ValueError("移除前投影发生变化")
    if not stat.S_ISDIR(info.st_mode):
        os.unlink(name, dir_fd=parent)
        return
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if not os.path.samestat(info, os.fstat(fd)) or set(os.listdir(fd)) != expected[5].keys():
            raise ValueError("投影目录变化")
        for child, child_info in expected[5].items():
            remove_verified(fd, child, child_info)
        if not os.path.samestat(info, os.stat(name, dir_fd=parent, follow_symlinks=False)):
            raise ValueError("投影目录替换")
        os.rmdir(name, dir_fd=parent)
    finally:
        os.close(fd)


def discard(archive, manifest):
    for key, expected in verified_roots(archive, manifest, archived=True).items():
        parent = archive / key.parent
        if parent.resolve(strict=True) != parent:
            raise ValueError("归档目录变化")
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            remove_verified(fd, key.name, expected)
        finally:
            os.close(fd)


def check_stamps(path, roots):
    # 扫描前已完整散列，扫描后核对每项身份和变更时间。私有归档内释放前再验证完整内容。
    def check(parent, name, expected):
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if fingerprint(info, None)[:5] != expected[:5]:
            raise ValueError("引用扫描期间投影变化")
        if stat.S_ISDIR(info.st_mode):
            fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            try:
                if not os.path.samestat(info, os.fstat(fd)) or set(os.listdir(fd)) != expected[5].keys():
                    raise ValueError("引用扫描期间目录变化")
                for child, details in expected[5].items():
                    check(fd, child, details)
            finally:
                os.close(fd)

    for key, expected in roots.items():
        parent = path / key.parent
        if parent.resolve(strict=True) != parent:
            raise ValueError("投影父目录变化")
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            check(fd, key.name, expected)
        finally:
            os.close(fd)
