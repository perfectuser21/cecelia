import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('./poteto-qa-release.py', import.meta.url));

it('生产切换仅交给该 SHA 的原生 drain 事务', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('qa_release', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
sha = 'b' * 40
for action in ['preflight','hold','apply','rollback','resume','attest']:
    assert r.cutover_command(sha, action) == ['/opt/homebrew/bin/node',
        '/usr/local/libexec/cecelia/pstack-qa-rollout/'+sha+'/qa-cutover.cjs', action, sha]
for action in ['activate','force','--admin']:
    try:
        r.cutover_command(sha, action)
        raise AssertionError('unsupported operation')
    except ValueError: pass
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
    r.ACTIVE = root / 'config' / 'active.json'
    r.put(r.ACTIVE.parent/'poteto-qa-toonflow-cases.json', b'toonflow')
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
    for name in ('poteto-qa-launch.mjs', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs',
                 'poteto-qa-registrar-service.mjs', 'poteto-qa-registrar-replay.mjs', 'install-poteto-qa-registrar.py',
                 'poteto-qa-live-agents-executor.mjs', 'poteto-qa-live-agents-preload.mjs', 'poteto-qa-live-agents-broker.mjs',
                 'poteto-qa-live-agents-runtime.mjs'):
        r.put(repo / r.MODULES / name, b'export const version = 1;')
    r.put(repo / r.MODULES / 'poteto-qa-live-agents-run.mjs', b"import './poteto-qa-live-agents-runtime.mjs';")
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
    assert (out / 'release/probe/poteto-qa-probe.mjs').read_bytes() == b'export const version = 1;'
    assert (out / 'release/probe/workspace-cases.json').read_bytes() == b'workspace'
    contract = json.loads((out / 'contract/source-and-incumbent.json').read_bytes())
    assert r.MODULES + 'poteto-qa-live-agents-runtime.mjs' in contract['source_sha256_by_path']
    assert contract['issuer']['replace_only']['probe_profile'] == str(r.RELEASES/revision/'staging/probe.json')
    assert contract['preserved_input_sha256'][str(r.ACTIVE)] == r.digest(r.ACTIVE.read_bytes())
    stage_store = r.MODULES + 'poteto-qa-stage-store.mjs'
    stage_submit = r.MODULES + 'poteto-qa-stage-submit.mjs'
    assert stage_submit not in contract['source_sha256_by_path']
    service = repo/r.MODULES/'poteto-qa-registrar-service.mjs'
    service.write_bytes(b"import { version } from './poteto-qa-stage-store.mjs';")
    r.put(repo/stage_store, b'export const version = 1;')
    git('add', r.MODULES)
    git('-c','user.name=test','-c','user.email=test@example.org','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','missing sender')
    missing = git('rev-parse','HEAD')
    try:
        r.source_tree(repo, missing, root/'missing-sender', cache)
        raise AssertionError('a stage release may not omit its sender')
    except subprocess.CalledProcessError: pass
    r.put(repo/stage_submit, b'export const submit = 1;')
    git('add', r.MODULES)
    git('-c','user.name=test','-c','user.email=test@example.org','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','complete stage bundle')
    new_files, _ = r.source_tree(repo, git('rev-parse','HEAD'), root/'complete-sender', cache)
    assert all(item in new_files for item in (stage_store, stage_submit))
    (out/'release/probe/poteto-qa-cases.mjs').write_bytes(b'drift')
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
