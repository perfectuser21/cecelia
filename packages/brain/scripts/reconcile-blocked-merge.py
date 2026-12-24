#!/usr/bin/env python3
"""核对本机原执行记录。仅 --apply 调用 Brain 的受保护复核入口。"""

import argparse
import datetime as dt
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

ROOT = Path.home() / '.local/state/pstack'
GRANTS = Path(__file__).resolve().parents[1] / 'src/lib/blocked-merge-grants.json'
TASKS = '/api/brain/tasks/'
RECONCILE = '/api/brain/internal/coding-merge/reconcile'


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def brain(path, body=None):
    conn = http.client.HTTPConnection('localhost', 5221, timeout=60)
    try:
        if body is None:
            conn.request('GET', path)
        else:
            token = os.environ.get('CECELIA_INTERNAL_TOKEN')
            require(token, '缺少内部鉴权')
            conn.request('POST', path, json.dumps(body), {
                'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token,
            })
        response = conn.getresponse()
        data = json.load(response)
        require(response.status == 200, f"Brain HTTP {response.status} {data.get('code')}")
        return data
    finally:
        conn.close()


def open_regular(path, private=False):
    file = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb')
    info = os.fstat(file.fileno())
    require(stat.S_ISREG(info.st_mode), f'非常规文件 {path}')
    if private:
        require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600,
                f'运行文件属主或权限异常 {path}')
    return file


def artifacts(task):
    candidate = task['result']['ship_candidate']
    digests = []
    reports = 0
    for item in candidate['evidence']:
        path = Path(item['path'])
        require(path.is_absolute(), '缺少绝对产物路径')
        with open_regular(path) as file:
            data = file.read()
        digest = hashlib.sha256(data).hexdigest()
        require(digest == item['sha256'], f'产物摘要不符 {path}')
        digests.append(digest)
        if 'verifier' not in item:
            continue
        report = json.loads(data)['body'] if path.suffix == '.json' else data.decode()
        base, head = task['payload']['base_sha'], candidate['head_sha']
        require(item['head_sha'] == head and item.get('base_sha', base) == base
                and head in report and base in report and re.match(r'^(?:\*\*)?PASS\b', report),
                f'独立报告结论或基线、候选不符 {path}')
        reports += 1
    require(reports, '缺少独立验收报告')
    return digests


def check_runtime(task, grant, path):
    with open_regular(path, private=True) as file:
        state = json.load(file)
    owner = hashlib.sha256(state['owner'].encode()).hexdigest()
    require(owner == grant['owner_sha256'] and state['epoch'] == grant['epoch']
            and state['threadId'] == grant['thread_id'] and state['lockPid'] == grant['supervisor_pid'],
            '监督者身份或认领代次不符')
    head = task['result']['ship_candidate']['head_sha']
    def git(*args):
        return subprocess.check_output(['git', '--no-replace-objects', *args], cwd=state['cwd'],
                                       env={'PATH': os.environ['PATH'], 'HOME': str(Path.home())},
                                       text=True, timeout=10).strip()

    require(git('rev-parse', 'HEAD') == head and git('branch', '--show-current') == state['branch']
            and git('remote', 'get-url', 'origin') == 'https://github.com/' + task['result']['ship_candidate']['repo'] + '.git',
            '原工作树候选或仓库不符')
    require(state['id'] == task['id'] and state['repo'] == task['payload']['repo']
            and state['branch'] == task['payload']['branch'] and state.get('candidate', head) == head
            and state['selection'] == task['result']['coding_pathway_selection']
            and state['url'] == 'http://localhost:5221' + TASKS + task['id'], '原执行记录不符')
    until = dt.datetime.fromisoformat(state['until'].replace('Z', '+00:00'))
    require(until <= dt.datetime.now(dt.timezone.utc), '本机租约未过期')
    status = json.loads(subprocess.check_output(
        [Path.home() / '.local/bin/pstack-runtime.mjs', 'status', task['id']],
        env={'HOME': str(Path.home()), 'PATH': os.environ['PATH']}, timeout=10))
    require(status['running'] is False and status['status'] in ('blocked', 'lease_lost')
            and status['runtime'] == 'codex' and all(status.get(k) == state[k] for k in
            ('id', 'status', 'runtime', 'threadId', 'updatedAt')), '原监督仍运行或状态不符')
    pid = state['lockPid']
    require(type(pid) is int and pid > 1, '监督进程号无效')
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        pass
    else:
        raise ValueError('原监督进程号仍在使用')
    for suffix in ('.lock', '.stop'):
        require(not os.path.lexists(str(path) + suffix), f'检测到 {suffix}')
    return state['status']


def verify_snapshot(task, result, grant):
    frozen = [task['id'], task['description'], task['payload'], result]
    snapshot = json.dumps(frozen, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    require(task['id'] == grant['id'] and hashlib.sha256(snapshot.encode()).hexdigest() == grant['snapshot'],
            '原单快照变化，请读回原单确认')


def verify_original(task, grant):
    result = dict(task['result'])
    for key in ('handoff', 'ship_terminal', 'verified_merge_reconciliation'):
        del result[key]
    candidate = result['ship_candidate'] = dict(result['ship_candidate'])
    criterion = grant['criterion']
    if criterion:
        links = candidate.pop('dod_report_links')
        reports = [r for r in candidate['evidence'] if 'verifier' in r
                   and r['sha256'] not in candidate['dod_evidence'].values()]
        require(len(reports) == 1, '独立报告不唯一')
        report = reports[0]
        require(links == [dict(criterion=criterion, original_sha256=candidate['dod_evidence'][criterion],
                               report_sha256=report['sha256'], verifier=report['verifier'],
                               base_sha=report['base_sha'], head_sha=report['head_sha'])], '报告关联不符')
    verify_snapshot(task, result, grant)


def reconcile(grant, apply):
    task_id = grant['id']
    task = brain(TASKS + task_id)
    if task['status'] == 'completed':
        result = task['result']
        receipt = result['verified_merge_reconciliation']
        terminal = result['ship_terminal']
        verify_original(task, grant)
        require(result['handoff']['task_id'] == task_id and receipt['authority_epoch'] == grant['authority_epoch']
                and result['handoff']['artifacts']['pr_urls'] == [receipt['pr_url']]
                and all(terminal[k] == result['ship_candidate'][k] for k in
                        ('repo', 'pr_number', 'pr_url', 'head_sha', 'task_id', 'actor'))
                and task['id'] == receipt['task_id'] == terminal['task_id'] == task_id
                and receipt['snapshot'] == grant['snapshot'] and receipt['authority_id'] == grant['authority_id']
                and receipt['source_status'] == 'blocked' and receipt['source_error'] == 'PR_MERGE_UNVERIFIED'
                and re.fullmatch('[0-9a-f]{40}', receipt['merge_sha'])
                and terminal['pending_criteria'] == [] and result['handoff']['verdict'] == 'PASS'
                and result['handoff']['next_steps'] == [] and terminal['pr_state'] == 'MERGED'
                and all(terminal[k] == receipt[k] for k in ('repo', 'pr_number', 'pr_url', 'head_sha', 'merge_sha')),
                '终态或交接回执不一致')
        return {'task_id': task_id, 'status': 'completed', 'read_only': True, 'merge_sha': receipt['merge_sha']}
    verify_snapshot(task, task['result'], grant)
    require(task['status'] == 'blocked' and task['blocked_reason'] == 'pr_not_merged'
            and task['blocked_detail']['message'] == 'PR_MERGE_UNVERIFIED', '阻塞原因不符')
    info = ROOT.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o700, '运行目录权限异常')
    path = ROOT / (task_id + '.json')
    guard = Path(str(path) + '.flock')
    with open_regular(guard, private=True) as file:
        fcntl.flock(file, fcntl.LOCK_SH | fcntl.LOCK_NB)
        hashes = artifacts(task)
        status = check_runtime(task, grant, path)
        locked = os.fstat(file.fileno())
        require(os.path.samestat(locked, guard.lstat()) and locked.st_size == 0, '客户端退出未确认')
        if not apply:
            return {'task_id': task_id, 'status': status, 'artifacts': len(hashes), 'read_only': True}
        proof = {k: grant[k] for k in ('authority_id', 'epoch', 'owner_sha256', 'thread_id', 'supervisor_pid')}
        now = dt.datetime.now(dt.timezone.utc).isoformat(timespec='milliseconds')
        proof.update(status=status, artifacts=hashes, client_exited=True, supervisor_exited=True,
                     stop_requested=False, checked_at=now.replace('+00:00', 'Z'))
        return brain(RECONCILE, {'task_id': task_id, 'history': proof})


def main():
    grants = json.loads(GRANTS.read_text())
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('task_id', choices=grants)
    parser.add_argument('--apply', action='store_true', help='提交受保护复核')
    args = parser.parse_args()
    grant = grants[args.task_id]
    require(grant['id'] == args.task_id, '授权清单身份不符')
    print(json.dumps(reconcile(grant, args.apply), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError, http.client.HTTPException) as error:
        sys.exit(str(error))
