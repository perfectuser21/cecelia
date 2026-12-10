import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('./poteto-qa-release.py', import.meta.url));

it('隔离发行的原子切换可恢复旧指针，摘要变化在切换前拒绝', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import hashlib, importlib.util, json, pathlib, tempfile
spec = importlib.util.spec_from_file_location('qa_release', __import__('sys').argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    pointer = root / 'profile.json'
    pointer.write_bytes(b'old')
    old = release.digest(b'old')
    release.switch_pointer(pointer, old, b'new', uid=__import__('os').getuid(), gid=__import__('os').getgid())
    assert pointer.read_bytes() == b'new'
    try:
        release.switch_pointer(pointer, old, b'wrong', uid=__import__('os').getuid(), gid=__import__('os').getgid())
        raise AssertionError('stale writer')
    except ValueError:
        assert pointer.read_bytes() == b'new'
    release.switch_pointer(pointer, release.digest(b'new'), b'old', uid=__import__('os').getuid(), gid=__import__('os').getgid())
    assert pointer.read_bytes() == b'old'
`, script], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
});

it('隔离构建从 Git 对象、SRI 和现役四文件生成两层清单，发现既有发行或产物漂移就拒绝', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import base64, hashlib, importlib.util, io, json, os, pathlib, subprocess, sys, tarfile, tempfile
spec = importlib.util.spec_from_file_location('release', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    r.RELEASES = root / 'runtime'
    r.ACTIVE = root / 'active.json'
    old_sha = 'a' * 40
    old = r.RELEASES / old_sha
    r.put(old / 'SOURCE_REVISION', old_sha.encode())
    for lane in ('launcher', 'probe'):
        profile = {'release': str(old / lane), 'launcher': str(old / lane / 'run-poteto-qa'), 'artifacts': {}}
        for name in r.PROFILE_FILES:
            data = ('exec ' + str(old) + '/entry' if name == 'run-poteto-qa' else name).encode()
            r.put(old / lane / name, data)
            profile['artifacts'][name] = r.digest(data)
        profile['sha256'] = profile['artifacts']['run-poteto-qa']
        r.put(r.ACTIVE if lane == 'launcher' else old / 'staging/probe.json', r.packed(profile))
    r.put(old / 'probe/workspace-cases.json', b'workspace')
    issuer = {key: 'fixture' for key in ('actor', 'brain_token_file', 'brain_url', 'codex_bin', 'model', 'scratch_root', 'signing_key_file')}
    issuer.update(after_merge=[], github_token_file='/usr/local/etc/cecelia/poteto-qa-github-token', codex_auth={'mode':'codex', 'home':'/var/empty'}, probe_profile=str(old/'staging/probe.json'))
    r.put(old / 'staging/issuer.json', r.packed(issuer))
    cache = root / 'cache'
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
        for name in ('package.json', 'LICENSE.md', 'lib/marked.esm.js'):
            content = b'{}'
            info = tarfile.TarInfo('package/' + name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
    dist = buffer.getvalue()
    checksum = hashlib.sha512(dist).digest()
    key = checksum.hex()
    r.put(cache / '_cacache/content-v2/sha512' / key[:2] / key[2:4] / key[4:], dist)
    repo = root / 'source'
    version = {'dependencies': {'marked': '1.0.0'}}
    marked = {'version':'1.0.0', 'integrity':'sha512-' + base64.b64encode(checksum).decode()}
    for name, alias in [('package-lock.json', 'packages/brain'), ('packages/brain/package-lock.json', '')]:
        r.put(repo / name, r.packed({'packages':{alias: version,'node_modules/marked':marked}}))
    r.put(repo / 'packages/brain/package.json', r.packed(version))
    for name in ('poteto-qa-launch.mjs', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs'):
        r.put(repo / r.MODULES / name, b'export const version = 1;')
    def git(*args):
        return subprocess.check_output(['git', '-C', str(repo), *args], stderr=subprocess.DEVNULL).decode().strip()
    git('init', '-q')
    git('add', '.')
    git('-c','user.name=test','-c','user.email=test@example.org','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','test')
    revision = git('rev-parse','HEAD')
    (repo / r.MODULES / 'poteto-qa-probe.mjs').write_bytes(b'dirty worktree')
    out = root / 'stage'
    out.mkdir()
    r.stage(repo, revision, cache, out)
    r.verify(out, revision)
    assert (out / 'probe/poteto-qa-probe.mjs').read_bytes() == b'export const version = 1;'
    assert (out / 'probe/workspace-cases.json').read_bytes() == b'workspace'
    assert json.loads((out / 'staging/issuer.json').read_bytes())['probe_profile'] == str(r.RELEASES/revision/'staging/probe.json')
    assert (out/'staging/previous-profile.json').read_bytes() == r.ACTIVE.read_bytes()
    (out/'probe/poteto-qa-cases.mjs').write_bytes(b'drift')
    try:
        r.verify(out, revision)
        raise AssertionError('accepted modified bundle')
    except ValueError: pass
    (old/'launcher/poteto-qa-probe.mjs').write_bytes(b'drift')
    try:
        r.stage(repo, revision, cache, root/'next')
        raise AssertionError('accepted modified incumbent')
    except ValueError: pass
`, script], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
});
