#!/usr/bin/env python3
"""从同一 Git commit 组装 M4 双层独立 QA 发行。stage 离线构建，prepare 落盘，activate/rollback 原子切换。"""
import argparse
import base64
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile

RELEASES = Path('/usr/local/libexec/cecelia/poteto-qa-releases')
ACTIVE = Path('/usr/local/etc/cecelia/poteto-qa-launcher.json')
MODULES = 'packages/brain/scripts/fleet-worker/'
PROFILE_FILES = ('run-poteto-qa', 'poteto-qa-cases.json', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs')
SOURCE_REF = re.compile(r'''(?:from\s+|import\s*\(?\s*|require\(\s*|URL\(\s*)['"](\.{1,2}/[^'"]+)['"]''')
SHA = re.compile(r'[a-f0-9]{40}')
DIGEST = re.compile(r'[a-f0-9]{64}')


def check(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def packed(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode()


def put(file, data, mode=0o640):
    file.parent.mkdir(parents=True, exist_ok=True)
    with file.open('xb') as stream:
        os.fchmod(stream.fileno(), mode)
        stream.write(data)


def live(file):
    try:
        return file.read_bytes()
    except PermissionError:
        return subprocess.check_output(['/usr/bin/sudo', '-n', '/bin/cat', str(file)])


def git(repo, *args):
    return subprocess.check_output(['/usr/bin/git', '--no-replace-objects', '-c',
                                   'safe.directory=' + str(repo), '-C', str(repo), *args])


def source_tree(repo, revision, out, cache):
    def blob(name):
        return git(repo, 'show', revision + ':' + name)

    check(git(repo, 'rev-parse', revision + '^{commit}').decode().strip() == revision, '提交不符')
    pending = [MODULES + name for name in ('poteto-qa-launch.mjs', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs')]
    files = {}
    while pending:
        name = pending.pop()
        if name in files:
            continue
        check(name.startswith('packages/brain/') and '..' not in Path(name).parts, '源路径越界')
        data = blob(name)
        files[name] = data
        pending.extend(posixpath.normpath(posixpath.join(posixpath.dirname(name), dependency))
                       for dependency in SOURCE_REF.findall(data.decode()))
    files['packages/brain/package.json'] = blob('packages/brain/package.json')
    for name, data in files.items():
        put(out / name, data)
    # QA 的运行时外部包仅有 marked，验证两个锁文件的 npm SRI，再解出实际入口。
    root_lock = json.loads(blob('package-lock.json'))['packages']
    brain_lock = json.loads(blob('packages/brain/package-lock.json'))['packages']
    locked = brain_lock['node_modules/marked']
    other = root_lock['node_modules/marked']
    check(locked['integrity'] == other['integrity'] and locked['version'] == other['version']
          and all(pkg['dependencies']['marked'] == locked['version'] for pkg in (
              root_lock['packages/brain'], brain_lock[''], json.loads(files['packages/brain/package.json']))),
          'marked 锁文件不一致')
    algo, encoded = locked['integrity'].split('-', 1)
    check(algo == 'sha512', 'marked 摘要算法不符')
    expected = base64.b64decode(encoded, validate=True)
    key = expected.hex()
    archive = (cache / '_cacache/content-v2/sha512' / key[:2] / key[2:4] / key[4:]).read_bytes()
    check(hashlib.sha512(archive).digest() == expected, 'marked 包摘要不符')
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as package:
        for filename in ('package.json', 'LICENSE.md', 'lib/marked.esm.js'):
            entry = package.getmember('package/' + filename)
            check(entry.isfile(), 'marked 文件类型不符')
            put(out / 'packages/brain/node_modules/marked' / filename, package.extractfile(entry).read())
    return files


def check_profile(profile, lane, read):
    check(set(profile) == {'release', 'launcher', 'sha256', 'artifacts'}
          and profile['release'] == str(lane) and profile['launcher'] == str(lane / 'run-poteto-qa')
          and set(profile['artifacts']) == set(PROFILE_FILES), '四文件 profile 不符')
    data = {name: read(lane / name) for name in PROFILE_FILES}
    actual = {name: digest(contents) for name, contents in data.items()}
    check(actual == profile['artifacts'] and profile['sha256'] == actual['run-poteto-qa'], '受保护发行摘要不符')
    return data


def incumbent(active):
    profile = json.loads(active)
    lane = Path(profile['release'])
    old = lane.parent
    check(old.parent == RELEASES and SHA.fullmatch(old.name) and lane.name == 'launcher', '现役发行路径不符')
    check(live(old / 'SOURCE_REVISION').decode().strip() == old.name, '现役提交不符')
    return old


def issuer_settings(old, new):
    config = json.loads(live(old / 'staging/issuer.json'))
    expected = {'actor', 'after_merge', 'brain_token_file', 'brain_url', 'codex_auth', 'codex_bin',
                'github_token_file', 'model', 'probe_profile', 'scratch_root', 'signing_key_file'}
    check(set(config) == expected and set(config['codex_auth']) == {'home', 'mode'}
          and config['probe_profile'] == str(old / 'staging/probe.json'), '签发器与现役探针不符')
    check(config['github_token_file'] == '/usr/local/etc/cecelia/poteto-qa-github-token', '独立 GitHub 票据位置不符')
    return {**config, 'probe_profile': str(new / 'staging/probe.json')}


def stage(repo, revision, cache, out):
    active = live(ACTIVE)
    old = incumbent(active)
    final = RELEASES / revision
    check(old != final, '候选已生效')
    files = source_tree(repo, revision, out, cache)
    issuer = issuer_settings(old, final)
    put(out / 'staging/issuer.json', packed(issuer), 0o600)
    for lane, name in [('launcher', 'outer-profile.json'), ('probe', 'probe.json')]:
        previous = json.loads(active if lane == 'launcher' else live(old / 'staging/probe.json'))
        inputs = check_profile(previous, old / lane, live)
        hashes = {}
        for file, data in inputs.items():
            if file == 'run-poteto-qa':
                check(str(old).encode() in data, '启动器没有绑定现役发行')
                data = data.replace(str(old).encode(), str(final).encode())
            elif file.endswith('.mjs'):
                data = files[MODULES + file]
            put(out / lane / file, data, 0o750 if file == 'run-poteto-qa' else 0o640)
            hashes[file] = digest(data)
        put(out / 'staging' / name, packed({'artifacts': hashes, 'release': str(final / lane),
            'launcher': str(final / lane / 'run-poteto-qa'), 'sha256': hashes['run-poteto-qa']}))
    put(out / 'probe/workspace-cases.json', live(old / 'probe/workspace-cases.json'))
    put(out / 'staging/previous-profile.json', active)
    put(out / 'SOURCE_REVISION', (revision + '\n').encode())
    records = {str(file.relative_to(out)): digest(file.read_bytes())
               for file in sorted(out.rglob('*')) if file.is_file()}
    put(out / 'FILES.sha256.json', packed(records))
    check(live(ACTIVE) == active, '组装期间现役 profile 已变化')
    return digest(active)


def verify(root, revision):
    check((root / 'SOURCE_REVISION').read_text().strip() == revision, '发行版本不符')
    records = json.loads((root / 'FILES.sha256.json').read_bytes())
    actual = {}
    for path in root.rglob('*'):
        check(not path.is_symlink(), '发行含间接文件')
        if path.is_file() and path.name != 'FILES.sha256.json':
            actual[str(path.relative_to(root))] = digest(path.read_bytes())
    check(records == actual, '发行内容不完整或已变化')
    final = RELEASES / revision
    for lane, file in [('launcher', 'outer-profile.json'), ('probe', 'probe.json')]:
        profile = json.loads((root / 'staging' / file).read_bytes())
        check_profile(profile, final / lane, lambda p: (root / p.relative_to(final)).read_bytes())
    return digest(packed(records))


def switch_pointer(pointer, expected, profile, uid, gid):
    lock = pointer.parent / '.poteto-qa-release.lock'
    with lock.open('ab') as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        check(digest(pointer.read_bytes()) == expected, '现役已变化，未切换')
        fd, name = tempfile.mkstemp(dir=pointer.parent, prefix='.poteto-qa-profile-')
        try:
            with os.fdopen(fd, 'wb') as stream:
                os.fchown(stream.fileno(), uid, gid)
                os.fchmod(stream.fileno(), 0o640)
                stream.write(profile)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, pointer)
            parent = os.open(pointer.parent, os.O_RDONLY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
        finally:
            Path(name).unlink(missing_ok=True)


def owned_tree(out, qa_uid, qa_gid):
    for path in [out, *out.rglob('*')]:
        check(not path.is_symlink(), '发行含间接文件')
        issuer = path == out / 'staging/issuer.json'
        os.chown(path, qa_uid if issuer else 0, qa_gid)
        path.chmod(0o600 if issuer else (0o750 if path.is_dir() or path.name == 'run-poteto-qa' else 0o640))


def verify_owners(root, qa_uid, qa_gid):
    for file in [root, *root.rglob('*')]:
        info = file.lstat()
        issuer = file == root / 'staging/issuer.json'
        check((stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))
              and info.st_uid == (qa_uid if issuer else 0) and info.st_gid == qa_gid
              and stat.S_IMODE(info.st_mode) == (0o600 if issuer else (
                  0o750 if stat.S_ISDIR(info.st_mode) or file.name == 'run-poteto-qa' else 0o640)),
              '发行文件权限不符')


def verify_merged(repo, revision):
    remote = 'https://github.com/perfectuser21/cecelia.git'
    main = subprocess.check_output(['/usr/bin/git', 'ls-remote', '--exit-code', remote, 'refs/heads/main'],
        env={'PATH': '/usr/bin:/bin', 'HOME': '/var/empty', 'GIT_CONFIG_GLOBAL': '/dev/null',
             'GIT_CONFIG_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0'}, cwd='/', timeout=30).decode().split()
    check(len(main) == 2 and SHA.fullmatch(main[0]) and main[1] == 'refs/heads/main', '无法验证当前 GitHub main')
    git(repo, 'merge-base', '--is-ancestor', revision, main[0])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    for operation in ('stage', 'prepare', 'activate', 'rollback'):
        command = commands.add_parser(operation)
        command.add_argument('revision')
        if operation in ('stage', 'prepare'):
            command.add_argument('repo', type=Path)
            command.add_argument('--npm-cache', type=Path, required=True)
        if operation == 'stage':
            command.add_argument('output', type=Path)
        else:
            command.add_argument('--expected-active', required=True)
    args = parser.parse_args()
    os.umask(0o027)
    check(SHA.fullmatch(args.revision), '需要完整提交')
    final = RELEASES / args.revision
    if args.operation == 'stage':
        out = args.output.resolve()
        check(not out.is_relative_to(RELEASES) and not out.is_relative_to(ACTIVE.parent), 'stage 需要隔离目录')
        out.mkdir(mode=0o700)
        try:
            previous = stage(args.repo.resolve(), args.revision, args.npm_cache, out)
            result = verify(out, args.revision)
        except Exception:
            shutil.rmtree(out)
            raise
        print(json.dumps({'revision': args.revision, 'files_sha256': result, 'expected_active': previous}))
        return
    import pwd
    check(os.geteuid() == 0 and DIGEST.fullmatch(args.expected_active), '需要主机 root 与完整现役 profile 摘要')
    for directory in (RELEASES, ACTIVE.parent):
        for item in (directory, *directory.parents):
            st = item.lstat()
            check(stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022, '发行目录未受保护')
    qa = pwd.getpwnam('_cecelia')
    current = live(ACTIVE)
    check(digest(current) == args.expected_active, '现役 profile 已变化')
    if args.operation == 'prepare':
        repo = args.repo.resolve()
        url = git(repo, 'remote', 'get-url', 'origin').decode().strip()
        check(url in ('https://github.com/perfectuser21/cecelia.git', 'https://github.com/perfectuser21/cecelia',
                      'git@github.com:perfectuser21/cecelia.git'), '发行来源仓库不符')
        verify_merged(repo, args.revision)
        if not final.exists():
            out = Path(tempfile.mkdtemp(dir=RELEASES, prefix='.stage-'))
            try:
                check(stage(repo, args.revision, args.npm_cache, out) == args.expected_active, '基准已变化')
                verify(out, args.revision)
                owned_tree(out, qa.pw_uid, qa.pw_gid)
                out.rename(final)
            finally:
                if out.exists():
                    shutil.rmtree(out)
        verify_owners(final, qa.pw_uid, qa.pw_gid)
        result = verify(final, args.revision)
        check(digest((final / 'staging/previous-profile.json').read_bytes()) == args.expected_active, '已准备的发行基准不同')
    else:
        verify_owners(final, qa.pw_uid, qa.pw_gid)
        result = verify(final, args.revision)
        previous = (final / 'staging/previous-profile.json').read_bytes()
        candidate = (final / 'staging/outer-profile.json').read_bytes()
        if args.operation == 'activate':
            check(previous == current, '候选所依据的现役发行已变化')
            target = candidate
        else:
            check(candidate == current, '回退对象不是现役发行')
            old = incumbent(previous)
            check_profile(json.loads(previous), old / 'launcher', live)
            check_profile(json.loads(live(old / 'staging/probe.json')), old / 'probe', live)
            target = previous
        switch_pointer(ACTIVE, args.expected_active, target, 0, qa.pw_gid)
        check(live(ACTIVE) == target, '切换读回不符')
    print(json.dumps({'revision': args.revision, 'files_sha256': result, 'active_sha256': digest(live(ACTIVE))}))


if __name__ == '__main__':
    main()
