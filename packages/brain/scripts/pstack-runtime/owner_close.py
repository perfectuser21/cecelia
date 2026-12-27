import hashlib
import json
import os
import re
import stat
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
if HERE.name == "pstack-runtime" and not (HERE / "accepted_cleanup.py").exists():
    sys.path.insert(1, str(HERE.parents[3] / "scripts/dev/worktree"))

import accepted_cleanup as cleanup
import projections
import references
from accepted_cleanup import git, require


def directory(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and path.resolve(strict=True) == path and info.st_uid == os.getuid()
            and not info.st_mode & 0o022, "目录身份不可靠")
    return f"{path}:{info.st_dev}:{info.st_ino}"


def evidence(path, limit=4096, heartbeat=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and not info.st_mode & 0o022 and info.st_size <= limit, "凭证身份异常")
        data = stream.read(limit + 1)
        stamp = cleanup.stamp(path)
        require(stamp == (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns)
                and len(data) == info.st_size, "凭证读取时已变化")
        if heartbeat:
            stamp = (info.st_dev, info.st_ino, info.st_mode)
        return data, f"{stamp}:{hashlib.sha256(data).hexdigest()}"


def native_owner(request):
    state = request["state"]
    root = Path.home() / ".local/state/pstack"
    require(Path.cwd() == root and stat.S_IMODE(root.lstat().st_mode) == 0o700,
            "原生归还凭证目录不可靠")
    for suffix in (".json", ".json.lock", ".json.flock", ".json.stop"):
        require(cleanup.missing(root / (state["id"] + suffix)), "旧监督任务不能由原生入口接管")
    receipt = Path(os.environ["WATCHDOG_CLAIM_RECEIPT"])
    data, proof = evidence(receipt)
    require(receipt.resolve(strict=True) == receipt and stat.S_IMODE(receipt.lstat().st_mode) == 0o600,
            "非本人私有回执")
    claim = json.loads(data)
    require(claim["id"] == state["id"] and claim["executor_kind"] == "headed-session"
            and claim["claimed_by"] == state["owner"] and claim["claim_epoch"] == state["epoch"]
            and claim["claimed_at"] == state["claimed_at"], "认领回执变化")
    # 主仓 create 后可从同版任务树归还，不能换用其他实现。
    producer = {source.name: hashlib.sha256(source.read_bytes()).hexdigest()
                for source in [Path(__file__), Path(cleanup.__file__), Path(projections.__file__),
                               Path(references.__file__), HERE / "reference_events.py"]}
    return dict(root=directory(root), receipt=str(receipt), proof=proof, producer=producer)


def native_request():
    action = sys.argv[1]
    owner = os.environ["CECELIA_TASK_ID"]
    require(action in ("freeze", "release") and str(UUID(owner)) == owner
            and os.environ.get("CECELIA_REPO") == "cecelia" and not os.environ.get("CECELIA_RUN_ID"),
            "仅支持原生有头任务")
    root = Path.home() / ".local/state/pstack"
    if action == "freeze":
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory(root)
    os.chdir(root)
    session = os.environ["CODEX_THREAD_ID"]
    claim = json.loads(evidence(Path(os.environ["WATCHDOG_CLAIM_RECEIPT"]))[0])
    task = json.loads(cleanup.run("curl", "-q", "-fsS", "--noproxy", "*",
                                  f"http://localhost:5221/api/brain/tasks/{owner}"))
    payload = task["payload"]
    branch = payload["branch"]
    path = Path.home() / "worktrees/cecelia" / branch
    require(payload["base_sha"] == os.environ["CECELIA_BASE_SHA"]
            and payload["routing_receipt_id"] == os.environ["CECELIA_ROUTING_RECEIPT_ID"]
            and payload.get("delivery_scope") != "pr_only", "任务范围或路由不匹配")
    state = dict(id=owner, branch=branch, cwd=str(path), repo="cecelia", owner=claim["claimed_by"],
                 epoch=claim["claim_epoch"], claimed_at=claim["claimed_at"])
    request = dict(action=action, task=task, session=session, state=state, actor=state["owner"])
    native_owner(request)
    file = root / (owner + ".owner")
    if action == "freeze":
        require(str(path) == sys.argv[2] and task["claimed_at"] == claim["claimed_at"]
                and datetime.fromisoformat(claim["lease_until"].replace("Z", "+00:00")) > datetime.now(timezone.utc),
                "初始路径或认领不符")
        with file.open("xb") as stream:
            frozen = run(request)
            stream.write(json.dumps(frozen).encode())
        return dict(status="frozen")
    request["snapshot"] = json.loads(evidence(file, 8 * 1024 * 1024)[0])
    return run(request)


def heartbeat(request, path, main):
    branch = request["state"]["branch"]
    session = request["session"]
    if request["action"] == "release":
        saved = request["snapshot"]["identity"]["heartbeat"]
        if saved:
            try:
                os.kill(saved["pid"], 0)
            except ProcessLookupError:
                return saved
            raise cleanup.Protect("原工作树心跳仍在运行")
        return None
    light = main / ".cecelia/lights" / f"{session[:8]}-{branch}.live"
    if cleanup.missing(light):
        return None
    data, stamp = evidence(light, heartbeat=True)
    record = json.loads(data)
    pid = record["guardian_pid"]
    require(light.resolve(strict=True) == light and record["session_id"] == session
            and record["session_id_short"] == session[:8] and record["branch"] == branch
            and record["worktree_path"] == str(path) and type(pid) is int and pid > 1
            and cleanup.run("ps", "-ww", "-p", str(pid), "-o", "command=").strip().endswith(
                f"bash {main}/.cecelia/hb.sh {light}"), "心跳归属不符")
    return dict(pid=pid, path=str(light), stamp=stamp)


def identity(request, path, main, admin):
    state, task = request["state"], request["task"]
    owner, branch, session = state["id"], state["branch"], request["session"]
    payload = task["payload"]
    routing = payload["routing_receipt_id"]
    require(str(UUID(routing)) == routing and re.fullmatch("[a-f0-9]{40}", payload["base_sha"])
            and task["id"] == owner and task["task_type"] == "dev" and task["executor_kind"] == "headed-session"
            and payload["repo"] == state["repo"] == "cecelia" and payload["branch"] == branch
            and payload["work_kind"] == "coding_mutation" and payload["headed_manual"] in (True, "true")
            and not any(payload.get(key) for key in ("current_run_id", "headed_takeover", "commander_protocol",
                                                     "parallel_worker", "run_id")), "原单归属或运行身份异常")
    actor = request["actor"]
    selection = task["result"]["coding_pathway_selection"]
    require(actor and actor == selection["actor"] and state["owner"] and state["epoch"]
            and task.get("claim_epoch") in (None, state["epoch"])
            and session and session != "unknown" and re.fullmatch("[a-zA-Z0-9_-]{1,128}", session),
            "缺少原会话或领取身份")
    light = heartbeat(request, path, main)
    lock_data, lock_stamp = evidence(path / f".dev-lock.{branch}", heartbeat=light)
    lock = json.loads(lock_data)
    require(lock == dict(task_id=owner, routing_receipt_id=routing, repo="cecelia", branch=branch,
                         worktree_path=str(path), owner_session=session, run_id="", base_sha=payload["base_sha"],
                         session_id=lock["session_id"], created_at=lock["created_at"])
            and lock["created_at"] and re.fullmatch(r"headed-[1-9][0-9]*-" + re.escape(branch), lock["session_id"]),
            "开发锁与原单或原会话不符")
    if request["action"] == "freeze":
        require(lock["session_id"] == f"headed-{os.getppid()}-{branch}", "锁不属于本次初始化")
    marker, marker_stamp = evidence(path / f".dev-mode.{branch}", heartbeat=light)
    require(cleanup.task_id(path, branch) == owner and f"session_id: {session}" in marker.decode().splitlines(),
            "开发标记与原单或原会话不符")
    return dict(native=native_owner(request), owner=state["owner"], epoch=state["epoch"],
                task=owner, actor=actor, session=session,
                selection=selection, payload=payload, heartbeat=light,
                lock=lock_stamp, marker=marker_stamp, tree=directory(path), primary=directory(main),
                admin=directory(admin), common=directory(main / ".git"), gitfile=evidence(path / ".git")[1])


def checkout(path, main, admin, branch, head, light=None):
    trees = cleanup.registered(main)
    info = trees[path]
    require(next(iter(trees)) == main != path and "locked" not in info and "prunable" not in info
            and info["branch"] == "refs/heads/" + branch and info["HEAD"] == head
            and git(path, "symbolic-ref", "HEAD").strip() == info["branch"]
            and git(path, "rev-parse", "HEAD").strip() == head
            and admin.parent == main / ".git/worktrees" and admin.resolve(strict=True) == admin
            and git(path, "rev-parse", "--absolute-git-dir").rstrip("\n") == str(admin)
            and (admin / "gitdir").read_text().rstrip("\n") == str(path / ".git")
            and git(path, "rev-parse", "--show-toplevel").rstrip("\n") == str(path),
            "原生工作树或提交已变化")
    require(git(main, "remote", "get-url", "origin").strip().removesuffix(".git") in {
        f"https://github.com/{cleanup.REPO}", f"git@github.com:{cleanup.REPO}", f"ssh://git@github.com/{cleanup.REPO}"
    }, "主仓 origin 不符")
    cleanup.check_admin(path, admin)
    check_locks(path, main, branch, light)
    return trees


def check_locks(path, main, branch, light=None):
    require([p.name for p in path.iterdir() if p.name.startswith(".dev-lock")] == [f".dev-lock.{branch}"]
            and not os.path.lexists(main / ".git/refs/heads" / f"{branch}.lock")
            and list((main / ".cecelia/lights").glob(f"*-{branch}.live")) == ([Path(light["path"])] if light else []), "存在其他锁或心跳")


def inventory(path, branch, outputs):
    entries = git(path, "ls-files", "-v", "-z").split("\0")[:-1]
    require(all(item.startswith("H ") for item in entries)
            and not git(path, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"),
            "工作树不干净或索引有隐藏项")
    tracked = {Path(item[2:]) for item in entries}
    allowed = {Path(".git"), Path(f".dev-mode.{branch}"), Path(f".dev-lock.{branch}"), *outputs}
    require(len(allowed) == 3 + len(outputs)
            and all(p.parts and not p.is_absolute() and ".." not in p.parts for p in allowed),
            "投影路径异常")
    directories = {parent for item in tracked | allowed for parent in item.parents}
    require(allowed.isdisjoint(tracked | directories), "投影与受管内容重叠")
    pending = [Path(".")]
    while pending:
        relative = pending.pop()
        with os.scandir(path / relative) as children:
            for child in children:
                name = relative / child.name
                if name in directories:
                    require(child.is_dir(follow_symlinks=False), "工作树目录已替换")
                    pending.append(name)
                else:
                    require(name in tracked or name in allowed, "存在独有文件或目录")


def accepted(task, snapshot):
    result = task["result"]
    candidate, terminal = result["ship_candidate"], result["ship_terminal"]
    actor = snapshot["identity"]["actor"]
    branch, head = task["payload"]["branch"], candidate["head_sha"]
    require(task["status"] == "completed" and task.get("claimed_by") in (None, actor)
            and task.get("claimed_at") in (None, snapshot["claimed_at"])
            and candidate["actor"] == terminal["actor"] == actor
            and not candidate.get("run_id") and not terminal.get("run_id"), "原单交付身份变化")
    number = candidate["pr_number"]
    require(type(number) is int and number > 0, "PR 编号异常")
    url = f"https://github.com/{cleanup.REPO}/pull/{number}"
    handoff = result["handoff"]
    require(handoff["task_id"] == task["id"] and handoff["verdict"] == "PASS"
            and handoff["not_done"] == terminal["pending_criteria"] == []
            and result["merged"] is True and result["pr_url"] == url
            and result["pr_state"] == terminal["pr_state"] == "MERGED"
            and candidate["branch"] == branch and re.fullmatch("[a-f0-9]{40}", terminal["merge_sha"]),
            "交付未完成或未通过验收")
    for record in (candidate, terminal):
        require(record["repo"] == cleanup.REPO and record["task_id"] == task["id"]
                and record["head_sha"] == head and record["pr_url"] == url and record["pr_number"] == number,
                "交付记录不一致")
    pr = json.loads(cleanup.run("gh", "api", f"repos/{cleanup.REPO}/pulls/{number}"))
    require(pr["number"] == number and pr["html_url"] == url and pr["merged"] is True
            and pr["head"]["repo"]["full_name"] == pr["base"]["repo"]["full_name"] == cleanup.REPO
            and pr["base"]["ref"] == "main" and pr["head"]["ref"] == branch and pr["head"]["sha"] == head
            and pr["merge_commit_sha"] == terminal["merge_sha"]
            and datetime.fromisoformat(pr["merged_at"].replace("Z", "+00:00")) <= datetime.now(timezone.utc),
            "GitHub 合并信息不符")
    current = json.loads(cleanup.run("curl", "-q", "-fsS", "--noproxy", "*",
                                     f"http://localhost:5221/api/brain/tasks/{task['id']}"))
    fields = ("id", "task_type", "executor_kind", "status", "claimed_by", "claimed_at", "payload", "result")
    require(all(current.get(key) == task.get(key) for key in fields), "交付回执变化")
    return dict(head_sha=head, merge_sha=terminal["merge_sha"], pr_number=candidate["pr_number"],
                repo=cleanup.REPO, pr_url=url, pr_state=terminal["pr_state"], verdict=result["handoff"]["verdict"])


def archive(request, path, main, branch, outputs, delivery):
    root = Path.home() / ".local/state/pstack"
    snapshot = request["snapshot"]
    identity = snapshot["identity"]
    target = Path(tempfile.mkdtemp(prefix=identity["task"] + ".returned.", dir=root))
    (target / "receipt.json").write_text(json.dumps(dict(snapshot, delivery=delivery)))
    for name in outputs:
        source, dest = path / name, target / "projections" / name
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(source.parent.resolve(strict=True) == source.parent and not os.path.lexists(dest),
                "投影父路径或归档路径变化")
        before = source.lstat()
        source.rename(dest)
        require(os.path.samestat(before, dest.lstat()), "投影归档时变化")
    projections.discard(target / "projections", snapshot["projections"])
    lock = path / f".dev-lock.{branch}"
    check_locks(path, main, branch)
    before = lock.lstat()
    require(native_owner(request) == identity["native"] and directory(path) == identity["tree"]
            and evidence(lock, heartbeat=identity["heartbeat"])[1] == identity["lock"]
            and evidence(path / f".dev-mode.{branch}", heartbeat=identity["heartbeat"])[1] == identity["marker"], "归还前身份已变化")
    lock.rename(target / lock.name)
    require(os.path.samestat(before, (target / lock.name).lstat()), "开发锁归档时变化")
    return dict(status="archived", archive=str(target))


def run(request):
    state, task = request["state"], request["task"]
    path, branch = Path(state["cwd"]), state["branch"]
    require(re.fullmatch(r"cp-[A-Za-z0-9._-]+", branch)
            and path == Path.home() / "worktrees/cecelia" / branch and path.resolve(strict=True) == path,
            "非受管工作树")
    main = next(iter(cleanup.registered(path)))
    admin = Path(git(path, "rev-parse", "--absolute-git-dir").rstrip("\n"))
    frozen = identity(request, path, main, admin)
    if request["action"] == "freeze":
        require(task["status"] == "in_progress" and task["claimed_by"] == request["actor"] and task["claimed_at"],
                "原单不在执行中")
        checkout(path, main, admin, branch, task["payload"]["base_sha"], frozen["heartbeat"])
        inventory(path, branch, [])
        return dict(identity=frozen, claimed_at=task["claimed_at"], projections=projections.create(path, task["payload"]["base_sha"]))

    snapshot = request["snapshot"]
    require(request["action"] == "release" and snapshot["identity"] == frozen, "原单身份漂移")
    delivery = accepted(task, snapshot)
    head = delivery["head_sha"]
    trees = checkout(path, main, admin, branch, head)
    roots = projections.verified_roots(path, snapshot["projections"], False)
    outputs = list(roots)
    inventory(path, branch, outputs)
    require(accepted(task, snapshot) == delivery, "交付复核失败")
    with references.guard(trees, path) as finish:
        references.check(trees, path, Path.cwd())
        cleanup.no_users(path, admin)
        with cleanup.quickcheck_guard(admin) as held:
            require(checkout(path, main, admin, branch, head) == trees, "登记发生变化")
            inventory(path, branch, outputs)
            guard = admin / "quickcheck-worktree.lock"
            require(not os.path.lexists(os.getenv("CLEANUP_LOCK_DIR", "/tmp/cecelia-cleanup.lock"))
                    and (cleanup.missing(guard) if held is None else os.path.samestat(held, guard.lstat())),
                    "存在回收锁或 QuickCheck 锁变化")
            projections.check_stamps(path, roots)
            require(identity(request, path, main, admin) == frozen, "交还前复核失败")
            finish()
            return archive(request, path, main, branch, outputs, delivery)


if __name__ == "__main__":
    try:
        os.umask(0o077)
        result = native_request()
    except cleanup.Protect as error:
        result = dict(status="protected", reason=str(error))
    except Exception as error:
        result = dict(status="protected", reason=type(error).__name__)
    print(json.dumps(result, ensure_ascii=False))
