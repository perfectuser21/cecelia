#!/usr/bin/env bash
# 观察模式的执行现场挡板；调用方必须在写动作之前 return/continue。
janitor_observe_only() {
  [ "${DRY_RUN:-false}" = true ] || return 1
  printf '[DRY-RUN] %s\n' "$*"
  return 0
}

janitor_old_logs() {
  PATH="$PATH:/usr/sbin" python3 -I -S - "$1" "$2" <<'PY'
import os
import stat
import subprocess
import sys
import time


def unchanged(before, after):
    return (os.path.samestat(before, after) and
            before.st_ctime_ns == after.st_ctime_ns and
            before.st_mtime_ns == after.st_mtime_ns and
            before.st_uid == after.st_uid and after.st_nlink == 1)


def in_use(path, fd):
    probe = subprocess.run(["lsof", "-nP", "-Fpf", "--", path],
                           capture_output=True, timeout=15)
    records = probe.stdout.splitlines()
    pid = f"p{os.getpid()}".encode()
    descriptor = f"f{fd}".encode()
    if probe.returncode or probe.stderr or pid not in records or descriptor not in records:
        raise OSError(f"lsof 无法确认占用，退出码 {probe.returncode} {probe.stderr!r}")
    return records != [pid, descriptor]


root, dry_run = sys.argv[1:]
if root == "/tmp" and os.path.realpath(root) not in ("/tmp", "/private/tmp"):
    sys.exit("/tmp 指向未知目录，保留日志")
try:
    os.chdir(root)
    started = time.time_ns()
    scan = subprocess.run([
        "find", ".", "-maxdepth", "1", "(",
        "-name", "cecelia-*.log", "-mtime", "+3", "-o",
        "(", "-name", "cecelia-err.*", "-o", "-name", "cecelia-out.*", ")",
        "-mtime", "+1", ")", "-print0"
    ], capture_output=True)
except OSError as error:
    sys.exit(f"扫描失败，保留日志 {error}")
if scan.returncode or scan.stderr or (scan.stdout and not scan.stdout.endswith(b"\0")):
    sys.exit(f"扫描失败，保留日志，find 退出码 {scan.returncode} {scan.stderr!r}")

detected = deleted = kept = errors = 0
for path in scan.stdout.split(b"\0"):
    if not path:
        continue
    try:
        before = os.lstat(path)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.geteuid():
            kept += 1
            print(f"保护非普通文件、多链接或非本人日志 {os.fsdecode(path)!r}")
            continue
        if before.st_ctime_ns > started:
            raise OSError("扫描期间文件已变化")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            if not unchanged(before, os.fstat(fd)):
                raise OSError("打开时文件已变化")
            if in_use(path, fd):
                kept += 1
                print(f"保护在用日志 {os.fsdecode(path)!r}")
                continue
            if not unchanged(before, os.lstat(path)):
                raise OSError("占用检查期间文件已变化")
            detected += 1
            if dry_run == "false":
                os.unlink(path)
                deleted += 1
        finally:
            os.close(fd)
    except (OSError, subprocess.TimeoutExpired) as error:
        errors += 1
        print(f"保留日志 {os.fsdecode(path)!r}，错误 {error}")

print(f"检测 {detected} 个日志 / 清理 {deleted} / 保护 {kept} / 错误 {errors}")
sys.exit(int(errors != 0))
PY
}
