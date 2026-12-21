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
    base = 'sha256:aeaf290525a623a2182fdce5376ca914e9de2d0b1bab0ba18d7d07b9ea379033'
    manifest = {'schema_version':'poteto-qa-cases/v1', 'repo':'perfectuser21/cecelia',
                'image':base, 'cases':[{'id':'existing-case'}]}
    for lane in ('launcher', 'probe'):
        profile = {'release': str(old / lane), 'launcher': str(old / lane / 'run-poteto-qa'), 'artifacts': {}}
        for name in r.PROFILE_FILES:
            data = ('exec ' + str(old) + '/entry' if name == 'run-poteto-qa' else name).encode()
            if name == 'poteto-qa-cases.json':
                data = r.packed(manifest)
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
    version = {'type':'module','dependencies': {'marked': '1.0.0'}}
    marked = {'version':'1.0.0', 'integrity':'sha512-' + base64.b64encode(checksum).decode()}
    for name, alias in [('package-lock.json', 'packages/brain'), ('packages/brain/package-lock.json', '')]:
        r.put(repo / name, r.packed({'packages':{alias: version,'node_modules/marked':marked}}))
    r.put(repo / 'packages/brain/package.json', r.packed(version))
    for name in ('poteto-qa-launch.mjs', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs',
                 'poteto-qa-registrar-service.mjs', 'poteto-qa-registrar-replay.mjs', 'install-poteto-qa-registrar.py'):
        r.put(repo / r.MODULES / name, b'export const version = 1;')
    lib = pathlib.Path(spec.origin).parents[2] / 'src/lib'
    for name in ('poteto-playbooks.js','pstack-releases.json'):
        r.put(repo/'packages/brain/src/lib'/name,(lib/name).read_bytes())
    (repo/r.MODULES/'poteto-qa-launch.mjs').write_text("import '../../src/lib/poteto-playbooks.js';")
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
    manifest_path = 'packages/brain/src/lib/pstack-releases.json'
    assert (out/'release'/manifest_path).is_file(), '发行缺少冻结版本清单'
    current = subprocess.check_output(['node','--input-type=module','-e',
        "import {currentRelease} from './packages/brain/src/lib/poteto-playbooks.js'; console.log(JSON.stringify(currentRelease))"],
        cwd=out/'release')
    assert json.loads(current) == json.loads((lib/'pstack-releases.json').read_bytes())['current']
    assert (out / 'release/probe/poteto-qa-probe.mjs').read_bytes() == b'export const version = 1;'
    assert (out / 'release/probe/workspace-cases.json').read_bytes() == b'workspace'
    contract = json.loads((out / 'contract/source-and-incumbent.json').read_bytes())
    assert contract['issuer']['replace_only']['probe_profile'] == str(r.RELEASES/revision/'staging/probe.json')
    assert contract['preserved_input_sha256'][str(r.ACTIVE)] == r.digest(r.ACTIVE.read_bytes())
    for lane in ('launcher', 'probe'):
        assert (out / 'release'/lane/'poteto-qa-cases.json').read_bytes() == r.packed(manifest)
    assert 'brain_image' not in contract
    from unittest.mock import patch
    image = 'sha256:' + 'c'*64
    lock = r.digest((repo/'package-lock.json').read_bytes())
    (repo/'package-lock.json').write_bytes(b'dirty')
    read_git = r.git
    def escaped(repo, *args):
        if args == ('show', revision+':packages/brain/src/lib/poteto-playbooks.js'):
            return b"createRequire(import.meta.url)('../../../outside.json')"
        return read_git(repo,*args)
    with patch.object(r,'git',escaped):
        try:
            r.source_tree(repo, revision, root/'escape', cache)
            raise AssertionError('accepted outside source')
        except ValueError as error:
            assert str(error) == '源路径越界'
    def local_inspect(argv, **kwargs):
        if argv[:3] == ['docker','image','inspect']:
            assert argv[-1] == image
            if len(argv) == 4:
                return r.packed([dict(Id=image, Os='linux', Architecture='arm64', Config=dict(Labels={
                    'org.cecelia.qa.base':base, 'org.cecelia.qa.lock':lock}))])
            return r.packed({'id':image, 'base':base, 'lock':lock, 'os':'linux', 'arch':'arm64'})
        return original(argv, **kwargs)
    original = subprocess.check_output
    with patch.object(subprocess, 'check_output', local_inspect):
        bound = root / 'bound'
        # 从正式 CLI 开始，保留真实 Git 取件、清单组装和验包，外部安装器只记录调用。
        from contextlib import redirect_stdout
        r.AUTHORITY = root/'authority'
        calls, stdout = [], io.StringIO()
        original_run = subprocess.run
        def capture_verifier(command, *args, **kwargs):
            if command[0] == '/usr/bin/python3':
                calls.append((command, kwargs))
                return subprocess.CompletedProcess(command, 0)
            return original_run(command, *args, **kwargs)
        argv = [spec.origin,'stage',revision,str(repo),str(bound),'--npm-cache',str(cache),'--brain-image',image]
        with patch.object(sys, 'argv', argv), patch.object(subprocess,'run',capture_verifier), redirect_stdout(stdout):
            r.main()
        digest = r.verify(bound, revision)
        assert digest != r.verify(out, revision)
        assert calls == [(['/usr/bin/python3','-B',str(r.AUTHORITY/old_sha/'inactive-install.py'),
                          str(bound.resolve()),revision,digest,'--verify-only'],{'check':True})]
        assert json.loads(stdout.getvalue()) == {'revision':revision, 'bundle_sha256':digest,
                                                 'expected_active':r.digest(r.ACTIVE.read_bytes())}
        assert not (r.RELEASES/revision).exists()
        binding = json.loads((bound/'contract/source-and-incumbent.json').read_bytes())['brain_image']
        assert binding == {'image':image, 'base':base, 'lock_sha256':lock}
        assert (bound/'release/probe/workspace-cases.json').read_bytes() == b'workspace'
        for lane in ('launcher', 'probe'):
            assert json.loads((bound/'release'/lane/'poteto-qa-cases.json').read_bytes()) == dict(manifest,image=image)
            assert (old/lane/'poteto-qa-cases.json').read_bytes() == r.packed(manifest)
        # 同一现役清单只换来源身份。读回失败、复核期间变化及候选越权都必须拒绝。
        import http.client, uuid
        files = ['scripted', 'unexpected_observation', 'exploration', 'runtime', 'sandbox']
        prefix = 'packages/brain/scripts/f1-authority/'
        for name in files: r.put(repo/(prefix+name+'.mjs'), b'trusted')
        git('add',prefix)
        git('-c','user.name=test','-c','user.email=test@example.org','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','drivers')
        main = git('rev-parse','HEAD')
        def signed(**kwargs):
            data = dict(schema_version='f1-authority/v1', revision=main, source_set_sha256='e'*64,
                workflow_version_id=str(uuid.uuid4()),activity_version_id=str(uuid.uuid4()),
                contract_sha256='f'*64, layers=[dict(layer=name,driver_path=prefix+name+'.mjs',content_sha256=r.digest(b'trusted')) for name in files[:3]],
                support_files=[dict(path=prefix+name+'.mjs',content_sha256=r.digest(b'trusted')) for name in files[3:]])
            data.update(kwargs)
            return dict(data, digest=r.digest(json.dumps(data,sort_keys=True,separators=(',',':')).encode()),admission_only=False)
        first=signed()
        old_files={}
        for lane, profile_path in [('launcher',r.ACTIVE),('probe',old/'staging/probe.json')]:
            cases=old/lane/'poteto-qa-cases.json'
            old_files.update({cases:cases.read_bytes(),profile_path:profile_path.read_bytes()})
            cases.write_bytes(r.packed(dict(manifest,f1_authority=first)))
            profile=json.loads(profile_path.read_bytes())
            profile['artifacts'][cases.name]=r.digest(cases.read_bytes())
            profile_path.write_bytes(r.packed(profile))
        pr=71
        slug='perfectuser21/cecelia'
        ref=dict(repo=dict(full_name=slug))
        pull=dict(number=pr, state='open', draft=False, base=dict(ref,ref='main',sha=main), head=dict(ref,sha='d'*40))
        fresh=signed()
        response=dict(verdict='pass',task_id=str(uuid.uuid4()),repo=slug,pr=pr,base=main,head='d'*40,authority=fresh)
        def read(argv,**kw):
            assert 'CECELIA_INTERNAL_TOKEN' not in os.environ
            if argv[0]=='gh':
                return r.packed(pull if argv[-1].endswith('/pulls/71') else dict(object=dict(sha=main)))
            return local_inspect(argv,**kw)
        def build_f1(tag):
            dst=root/tag
            args=[spec.origin,'stage',main,str(repo),str(dst),'--npm-cache',str(cache),'--f1-pr','71']
            with patch.dict(os.environ,CECELIA_INTERNAL_TOKEN='fixture'), patch.object(sys,'argv',args), patch.object(subprocess,'run',capture_verifier), redirect_stdout(io.StringIO()):
                r.main()
            return dst
        with patch.object(subprocess,'check_output',read),patch.object(http.client,'HTTPConnection') as http:
            client=http.return_value
            reply=client.getresponse.return_value
            reply.status=200
            reply.read.side_effect=lambda *args:r.packed(response)
            aligned=build_f1('aligned')
            assert http.call_args.args[:2]==('127.0.0.1',5221)
            assert 'candidate/authority?' in client.request.call_args.args[1]
            for lane in ('probe','launcher'):
                assert json.loads((aligned/'release'/lane/'poteto-qa-cases.json').read_bytes())==dict(manifest,f1_authority=fresh)
            assert json.loads((aligned/'contract/source-and-incumbent.json').read_bytes())['f1_candidate']['head']==response['head']
            response['authority']=signed()
            changed=build_f1('changed')
            try: r.compare_release(changed,aligned,lock)
            except ValueError: pass
            else: raise AssertionError('复核接受了漂移的身份')
            for wrong in [dict(head='b'*40),dict(verdict='blocked'),dict(authority=dict(fresh,admission_only=True)),
                          dict(authority=dict(fresh,digest='a'*64)),dict(authority=signed(contract_sha256='a'*64))]:
                with patch.dict(response,wrong):
                    try: build_f1('bad-f1')
                    except ValueError: pass
                    else: raise AssertionError('接受错误的来源')
        for path, data in old_files.items(): path.write_bytes(data)
    contract_file = bound/'contract/source-and-incumbent.json'
    before = contract_file.read_bytes()
    contract_file.write_bytes(before.replace(image.encode(),('sha256:'+'e'*64).encode()))
    inventory = bound/'SHA256SUMS'
    inventory.write_text(inventory.read_text().replace(r.digest(before),r.digest(contract_file.read_bytes())))
    try:
        r.verify(bound, revision)
        raise AssertionError('accepted a different image in manifest and contract')
    except ValueError: pass
    for key in ['id','base','lock','os','arch']:
        wrong = dict(id=image,base=base,lock=lock,os='linux',arch='arm64')
        wrong[key] = 'f'*64
        with patch.object(subprocess, 'check_output', return_value=r.packed(wrong)):
            try:
                r.inspect_brain_image(image, lock)
                raise AssertionError('accepted mismatched ' + key)
            except ValueError: pass
    for wrong in [dict(manifest, repo='other/repo'),dict(manifest, image='sha256:'+'a'*64)]:
        try:
            r.bind_brain_manifest(r.packed(wrong),binding)
            raise AssertionError('accepted unrelated manifest')
        except ValueError: pass
    try:
        r.inspect_brain_image('brain:latest',lock)
        raise AssertionError('accepted mutable tag')
    except ValueError: pass
    (repo/'package-lock.json').write_bytes(r.git(repo, 'show', revision+':package-lock.json'))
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
    # 模拟首发绑定以后，直接换镜和先仅升级源码再换镜两条路径。
    import shutil
    def activate_fixture(bundle, sha):
        r.verify(bundle, sha)
        dest = r.RELEASES / sha
        shutil.copytree(bundle/'release',dest)
        authority = r.AUTHORITY / sha
        shutil.copytree(bundle/'contract',authority)
        inventory = (bundle/'SHA256SUMS').read_bytes()
        r.put(authority/'SHA256SUMS', inventory)
        r.put(authority/'APPROVED-SHA256SUMS', r.digest(inventory).encode())
        r.ACTIVE.write_bytes((authority/'expected-launcher-profile.json').read_bytes())
        r.put(dest/'staging/probe.json',(authority/'expected-probe-profile.json').read_bytes())
        r.put(dest/'staging/issuer.json',r.packed(dict(issuer,probe_profile=str(dest/'staging/probe.json'))))
        return authority
    def next_revision(number):
        (repo/'package-lock.json').write_bytes(r.packed(dict(json.loads(r.git(repo,'show',revision+':package-lock.json')),version=number)))
        git('add','package-lock.json')
        git('-c','user.name=test','-c','user.email=test@example.org','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','version')
        return git('rev-parse','HEAD')
    def expect_rejected(name):
        try:
            r.stage(repo,third,cache,root/name,brain_image=image)
            raise AssertionError('invalid incumbent: '+name)
        except (ValueError, FileNotFoundError): pass
    saved_active = r.ACTIVE.read_bytes()
    initial = root/'initial'
    with patch.object(subprocess,'check_output',local_inspect):
        r.stage(repo,revision,cache,initial,brain_image=image)
    activate_fixture(initial,revision)
    unchanged = git('rev-parse','HEAD')
    native = root/'unchanged-native'
    unchanged_bundle = root/'unchanged-candidate'
    r.stage(repo,unchanged,cache,native)
    r.stage(repo,unchanged,cache,unchanged_bundle)
    r.verify(unchanged_bundle,unchanged)
    with patch.object(subprocess,'check_output',local_inspect):
        r.compare_release(native,unchanged_bundle,lock)
    second = next_revision('2')
    image = 'sha256:' + 'd'*64
    lock = r.digest((repo/'package-lock.json').read_bytes())
    with patch.object(subprocess,'check_output',local_inspect):
        r.stage(repo,second,cache,root/'direct',brain_image=image)
        r.verify(root/'direct',second)
    middle = root/'middle'
    r.stage(repo,second,cache,middle)
    middle_contract = json.loads((middle/'contract/source-and-incumbent.json').read_bytes())
    assert middle_contract['brain_image'] == binding
    assert middle_contract['source_sha256_by_path']['package-lock.json'] == lock != binding['lock_sha256']
    with patch.object(subprocess,'check_output',local_inspect):
        r.compare_release(middle,root/'direct',lock)
    try:
        r.compare_release(middle,middle,lock)
        raise AssertionError('stale image lock')
    except ValueError as exc:
        assert '镜像未绑定当前锁文件' in str(exc)
    approved = activate_fixture(middle,second)
    third = next_revision('3')
    lock = r.digest((repo/'package-lock.json').read_bytes())
    final = root/'final'
    with patch.object(subprocess,'check_output',local_inspect):
        r.stage(repo,third,cache,final,brain_image=image)
        r.verify(final,third)
        for lane in ('launcher','probe'):
            assert json.loads((final/'release'/lane/'poteto-qa-cases.json').read_bytes()) == dict(manifest,image=image)
        evidence = approved/'source-and-incumbent.json'
        original_evidence = evidence.read_bytes()
        evidence.unlink()
        expect_rejected('missing')
        evidence.write_bytes(original_evidence+b' ')
        expect_rejected('unapproved')
        evidence.write_bytes(original_evidence)
        probe = r.RELEASES/second/'staging/probe.json'
        mismatch = r.RELEASES/second/'probe/poteto-qa-cases.json'
        mismatch.write_bytes(r.packed(dict(manifest,image='sha256:'+'f'*64)))
        profile = json.loads(probe.read_bytes())
        profile['artifacts']['poteto-qa-cases.json'] = r.digest(mismatch.read_bytes())
        probe.write_bytes(r.packed(profile))
        expect_rejected('mismatched-lanes')
        (r.RELEASES/second/'launcher/poteto-qa-cases.json').write_bytes(mismatch.read_bytes())
        launcher = json.loads(r.ACTIVE.read_bytes())
        launcher['artifacts']['poteto-qa-cases.json'] = r.digest(mismatch.read_bytes())
        r.ACTIVE.write_bytes(r.packed(launcher))
        expect_rejected('unapproved-lanes')
    r.ACTIVE.write_bytes(saved_active)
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

it('旧合同无镜像字段时只接受双层批准清单，保留真实构建锁，拒绝缺件和变造', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import importlib.util, sys, tempfile, json
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('qa_release', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
with tempfile.TemporaryDirectory() as tmp:
    r.RELEASES, r.AUTHORITY = Path(tmp)/'releases', Path(tmp)/'authority'
    revision = 'a'*40
    auth = r.AUTHORITY/revision
    image = 'sha256:'+'1'*64
    lock = '2'*64
    doc = {'revision':revision, 'source_sha256_by_path':{'package-lock.json':'3'*64}}
    data = r.packed({'repo':'perfectuser21/cecelia','image':image,'cases':[{'id':'preserved'}]})
    paths = [r.RELEASES/revision/lane/'poteto-qa-cases.json' for lane in ('launcher','probe')]
    for path in paths:
        r.put(path,data)
    def approve(contract, manifests):
        body = r.packed(contract)
        rows = [r.digest(body)+'  contract/source-and-incumbent.json']
        for path in manifests:
            rows.append(r.digest(path.read_bytes())+'  release/'+str(path.relative_to(r.RELEASES/revision)))
        inventory = (chr(10).join(rows)+chr(10)).encode()
        for name,raw in [('source-and-incumbent.json',body),('SHA256SUMS',inventory),
                         ('APPROVED-SHA256SUMS',r.digest(inventory).encode())]:
            (auth/name).write_bytes(raw)
    auth.mkdir(parents=True)
    def rejected():
        try:
            r.approved_binding(revision,{})
        except (ValueError, FileNotFoundError):
            return
        raise AssertionError('invalid legacy proof accepted')
    metadata = dict(id=image,os='linux',arch='arm64',base=r.BRAIN_BASE,lock=lock)
    approve(doc,paths)
    with patch.object(r.subprocess,'check_output',return_value=r.packed(metadata)):
        frozen = {}
        assert r.approved_binding(revision,frozen) == dict(image=image,base=r.BRAIN_BASE,lock_sha256=lock)
        assert all(frozen[path] == data for path in paths)
        for bad in (dict(doc,brain_image=None),dict(doc,brain_image_inherited_from='b'*40)):
            approve(bad,paths)
            rejected()
        approve(doc,paths[:1])
        rejected()
        approve(doc,paths+paths[:1])
        rejected()
        approve(doc,paths)
        paths[1].write_bytes(data+b' ')
        rejected()
        paths[1].write_bytes(r.packed(dict(json.loads(data),image='sha256:'+'4'*64)))
        approve(doc,paths)
        rejected()
        paths[1].write_bytes(data)
        approve(doc,paths)
        (auth/'APPROVED-SHA256SUMS').write_bytes(b'0'*64)
        rejected()
    approve(doc,paths)
    for key in ('lock','id','arch','os','base'):
        with patch.object(r.subprocess,'check_output',return_value=r.packed({**metadata,key:None})):
            rejected()
`, script], {encoding:'utf8'});
  expect(result.status, result.stderr).toBe(0);
});
