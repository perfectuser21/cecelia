#!/usr/bin/env python3
"""Start a local worker and its resource host on one private Unix connection."""
import json
import os
import re
import signal
import socket
import stat
import subprocess
import sys
import time

CONTROL_FD = "FOUNDATION_AGENT_ROOT_CONTROL_FD"
BUSINESS_SOCKET = "FOUNDATION_BUSINESS_SOCKET"
READBACK_VERIFIER = "FOUNDATION_READBACK_VERIFIER_SHA256"
BASE_ENV = ("PATH", "HOME", "TMPDIR", "LANG", "LC_ALL")


def read_config(filename):
    if not os.path.isabs(filename):
        raise ValueError("workflow_root_supervisor_config_invalid")
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 16384:
            raise ValueError("workflow_root_supervisor_config_invalid")
        config = json.load(source)
    required = {"worker", "service"}
    if not isinstance(config, dict) or not required <= set(config) <= required | {"business_socket", "readback_verifier_sha256"}:
        raise ValueError("workflow_root_supervisor_config_invalid")
    for command in (config["worker"], config["service"]):
        if not isinstance(command, list) or not command or not all(isinstance(arg, str) and "\0" not in arg for arg in command):
            raise ValueError("workflow_root_supervisor_config_invalid")
        if not os.path.isabs(command[0]) or not os.access(command[0], os.X_OK):
            raise ValueError("workflow_root_supervisor_command_invalid")
    address = config.get("business_socket")
    if "business_socket" in config and (
            not isinstance(address, str) or not os.path.isabs(address) or os.path.normpath(address) != address
            or len(address.encode("utf-8")) > 103 or any(ord(char) < 32 for char in address)
            or any(arg == "--socket" or arg.startswith("--socket=") for arg in config["service"])):
        raise ValueError("workflow_root_supervisor_socket_invalid")
    digest = config.get("readback_verifier_sha256")
    if "readback_verifier_sha256" in config and (not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)):
        raise ValueError("workflow_root_supervisor_readback_verifier_invalid")
    return config


def run(config):
    worker_env = os.environ.copy()
    service_env = {key: os.environ[key] for key in BASE_ENV if key in os.environ}
    service_command = config["service"]
    worker_env.pop(BUSINESS_SOCKET, None)
    worker_env.pop(READBACK_VERIFIER, None)
    if "readback_verifier_sha256" in config:
        worker_env[READBACK_VERIFIER] = config["readback_verifier_sha256"]
    if "business_socket" in config:
        address = config["business_socket"]
        worker_env[BUSINESS_SOCKET] = address
        service_command = [*service_command, "--socket", address]
    processes = []
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        worker, service = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        with worker, service:
            service_fd = service.fileno()
            processes.append(subprocess.Popen([*service_command, "--control-fd", str(service_fd)],
                                              env=service_env, pass_fds=(service_fd,), start_new_session=True))
            worker_fd = worker.fileno()
            worker_env[CONTROL_FD] = str(worker_fd)
            processes.append(subprocess.Popen(config["worker"], env=worker_env,
                                              pass_fds=(worker_fd,), start_new_session=True))
        resource_host, worker_process = processes
        while not stopping:
            worker_code = worker_process.poll()
            if worker_code is not None:
                return 0 if worker_code == 0 else 1
            if resource_host.poll() is not None:
                return 1
            time.sleep(0.1)
        return 0
    finally:
        if len(processes) == 2:
            terminate(processes[1])
        if processes:
            # EOF lets the resource host revoke and close its local listener itself.
            try:
                processes[0].wait(timeout=1)
            except subprocess.TimeoutExpired:
                terminate(processes[0])
        for role, child in zip(("resource_host", "worker"), processes):
            print(json.dumps({"event": "foundation_agent_root_process_exited", "role": role,
                              "pid": child.pid, "returncode": child.returncode}), file=sys.stderr, flush=True)


def terminate(child):
    if child.poll() is None:
        child.terminate()
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("workflow_root_supervisor_usage")
    try:
        sys.exit(run(read_config(sys.argv[1])))
    except (OSError, ValueError, TypeError):
        sys.exit("workflow_root_supervisor_failed")
