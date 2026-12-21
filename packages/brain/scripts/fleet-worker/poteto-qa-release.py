#!/usr/bin/env python3
"""从同一 Git commit 组装双层独立 QA 发行。stage 生成原生受保护发行包，安装、drain、切换和回退沿用逐 SHA 的现役事务。"""
import argparse
import importlib.util
import tempfile
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import tarfile

RELEASES = Path('/usr/local/libexec/cecelia/poteto-qa-releases')
ACTIVE = Path('/usr/local/etc/cecelia/poteto-qa-launcher.json')
AUTHORITY = Path('/usr/local/libexec/cecelia/pstack-qa-rollout')
MODULES = 'packages/brain/scripts/fleet-worker/'
PROFILE_FILES = ('run-poteto-qa', 'poteto-qa-cases.json', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs')
SOURCE_REF = re.compile(r'''(?:from\s+|import\s*\(?\s*|(?:require|URL|createRequire\s*\(\s*import\.meta\.url\s*\))\s*\(\s*)['"](\.{1,2}/[^'"]+)['"]''')
SHA = re.compile(r'[a-f0-9]{40}')
DIGEST = re.compile(r'[a-f0-9]{64}')
BRAIN_BASE = 'sha256:aeaf290525a623a2182fdce5376ca914e9de2d0b1bab0ba18d7d07b9ea379033'
IMAGE_ID = re.compile(r'sha256:[a-f0-9]{64}')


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
    pending = [MODULES + name for name in ('poteto-qa-launch.mjs', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs',
        'poteto-qa-registrar-service.mjs', 'poteto-qa-registrar-replay.mjs')]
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
        if name == MODULES + 'poteto-qa-stage-store.mjs':
            pending.append(MODULES + 'poteto-qa-stage-submit.mjs')
    installer = MODULES + 'install-poteto-qa-registrar.py'
    files[installer] = blob(installer)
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
    return files, locked['integrity']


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


def read_brain_image(image):
    check(IMAGE_ID.fullmatch(image) and image != BRAIN_BASE, '需要固定的 Brain 依赖镜像 ID')
    template = ('{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}},'
                '"base":{{json (index .Config.Labels "org.cecelia.qa.base")}},'
                '"lock":{{json (index .Config.Labels "org.cecelia.qa.lock")}}}')
    try:
        info = json.loads(subprocess.check_output(['docker', 'image', 'inspect', '--format', template, image],
                                                  stderr=subprocess.PIPE, timeout=30))
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise ValueError('无法读回本机 Brain 依赖镜像和标签') from error
    lock = info.get('lock') if isinstance(info, dict) else None
    check(isinstance(lock, str) and DIGEST.fullmatch(lock) and
          info == {'id': image, 'os': 'linux', 'arch': 'arm64', 'base': BRAIN_BASE, 'lock': lock},
          'Brain 依赖镜像身份、平台、基础镜像或工作区锁文件不符')
    return {'image': image, 'base': BRAIN_BASE, 'lock_sha256': lock}


def inspect_brain_image(image, lock):
    binding = read_brain_image(image)
    check(binding['lock_sha256'] == lock, 'Brain 依赖镜像工作区锁文件不符')
    return binding


def check_binding(binding):
    check(isinstance(binding, dict) and set(binding) == {'base', 'image', 'lock_sha256'}
          and binding['base'] == BRAIN_BASE and binding['image'] != BRAIN_BASE
          and isinstance(binding['image'], str) and IMAGE_ID.fullmatch(binding['image'])
          and isinstance(binding['lock_sha256'], str) and DIGEST.fullmatch(binding['lock_sha256']),
          'Brain 镜像绑定不符')


def approved_binding(revision, frozen):
    check(isinstance(revision, str) and SHA.fullmatch(revision), '继承来源无效')
    authority = AUTHORITY / revision
    def read(name):
        file = authority / name
        frozen[file] = live(file)
        return frozen[file]
    inventory = read('SHA256SUMS')
    check(digest(inventory) == read('APPROVED-SHA256SUMS').decode().strip(), '原发行摘要未经批准')
    body = read('source-and-incumbent.json')
    suffix = '  contract/source-and-incumbent.json'
    check([line for line in inventory.decode().splitlines() if line.endswith(suffix)] == [digest(body) + suffix],
          '原合同与批准清单不符')
    contract = json.loads(body)
    check(contract.get('revision') == revision, '原审批版本不符')
    if 'brain_image' in contract:
        check_binding(contract['brain_image'])
        return contract['brain_image']
    # 旧发行的源码锁并非镜像构建锁；双层清单必须逐字节命中批准清单，才可读该镜像的构建标签。
    check('brain_image_inherited_from' not in contract, '缺少继承镜像绑定')
    images = set()
    for lane in ('launcher', 'probe'):
        relative = lane + '/poteto-qa-cases.json'
        file = RELEASES / revision / relative
        frozen[file] = live(file)
        suffix = '  release/' + relative
        check([line for line in inventory.decode().splitlines() if line.endswith(suffix)]
              == [digest(frozen[file]) + suffix], '旧发行用例与批准清单不符')
        images.add(manifest_image(frozen[file]))
    check(len(images) == 1, '旧发行两层镜像不一致')
    return read_brain_image(images.pop())


def manifest_image(data):
    manifest = json.loads(data)
    check(manifest.get('repo') == 'perfectuser21/cecelia' and
          isinstance(manifest.get('image'), str) and IMAGE_ID.fullmatch(manifest['image']),
          'Cecelia 清单仓库或镜像不符')
    return manifest['image']


def bind_brain_manifest(data, binding, expected=BRAIN_BASE):
    check(manifest_image(data) == expected, '现役验收镜像与批准合同不符')
    return packed({**json.loads(data), 'image': binding['image']})


def tool(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def stage(repo, revision, cache, out, brain_image=None, f1=None):
    active = live(ACTIVE)
    old = incumbent(active)
    final = RELEASES / revision
    check(old != final, '候选已生效')
    release = out / 'release'
    contract = out / 'contract'
    files, integrity = source_tree(repo, revision, release, cache)
    binding = None
    if brain_image is not None:
        binding = inspect_brain_image(brain_image, digest(git(repo, 'show', revision + ':package-lock.json')))
    frozen = {ACTIVE: active}
    for path in (old / 'staging/probe.json', old / 'staging/issuer.json',
                 old / 'probe/workspace-cases.json', ACTIVE.parent / 'poteto-qa-toonflow-cases.json'):
        frozen[path] = live(path)
    issuer = json.loads(frozen[old / 'staging/issuer.json'])
    check(issuer['probe_profile'] == str(old / 'staging/probe.json')
          and issuer['github_token_file'] == '/usr/local/etc/cecelia/poteto-qa-github-token', '独立签发设置不符')
    profiles = {
        'launcher': check_profile(json.loads(active), old / 'launcher', live),
        'probe': check_profile(json.loads(frozen[old / 'staging/probe.json']), old / 'probe', live),
    }
    images = {manifest_image(inputs['poteto-qa-cases.json']) for inputs in profiles.values()}
    check(len(images) == 1, '现役两层清单镜像不一致')
    current = images.pop()
    inherited = {}
    if current != BRAIN_BASE:
        previous = approved_binding(old.name, frozen)
        check(previous['image'] == current, '现役验收镜像与批准合同不符')
        for lane, inputs in profiles.items():
            path = old / lane / 'poteto-qa-cases.json'
            if path in frozen:
                check(inputs['poteto-qa-cases.json'] == frozen[path], '现役用例与批准清单不符')
        if binding is None:
            # 仅源码变更时保留镜像的构建锁摘要，不用新版本的锁文件冒充原构建输入。
            binding = previous
            inherited = {'brain_image_inherited_from': old.name}
    if f1:
        authority, inherited['f1_candidate'] = tool('qa_release_f1').align(profiles, git, repo, revision, *f1)
    for lane, inputs in profiles.items():
        hashes = {}
        for name, data in inputs.items():
            if name == 'run-poteto-qa':
                check(str(old).encode() in data, '启动器未绑定现役发行')
                data = data.replace(str(old).encode(), str(final).encode())
            elif name == 'poteto-qa-cases.json':
                if brain_image is not None:
                    data = bind_brain_manifest(data, binding, current)
                if f1:
                    data = packed({**json.loads(data), 'f1_authority':authority})
            elif name.endswith('.mjs'):
                data = files[MODULES + name]
            put(release / lane / name, data, 0o750 if name == 'run-poteto-qa' else 0o640)
            hashes[name] = digest(data)
        put(contract / ('expected-' + lane + '-profile.json'), packed({'artifacts': hashes,
            'release': str(final / lane), 'launcher': str(final / lane / 'run-poteto-qa'), 'sha256': hashes['run-poteto-qa']}))
    put(release / 'probe/workspace-cases.json', frozen[old / 'probe/workspace-cases.json'])
    put(release / 'SOURCE_REVISION', (revision + '\n').encode())
    source_paths = sorted(set(files) | {'package-lock.json', 'packages/brain/package-lock.json'})
    source = git(repo, 'archive', '--format=tar', revision, '--', *source_paths)
    put(out / 'source.tar', source, 0o600)
    check(all(live(path) == data for path, data in frozen.items()), '组装期间现役设置已变化')
    put(contract / 'source-and-incumbent.json', packed({
        **({'brain_image': binding} if binding else {}), **inherited,
        'revision':revision, 'tree':git(repo, 'rev-parse', revision + '^{tree}').decode().strip(),
        'source_archive_sha256':digest(source), 'marked_sri':integrity,
        'source_sha256_by_path':{name:digest(git(repo, 'show', revision + ':' + name)) for name in source_paths},
        'preserved_input_sha256':{str(path):digest(data) for path, data in frozen.items()},
        'registry_root':'/usr/local/var/cecelia/poteto-qa-registrations',
        'issuer': {'incumbent':str(old / 'staging/issuer.json'), 'target':str(final / 'staging/issuer.json'),
                   'replace_only':{'probe_profile':str(final / 'staging/probe.json')}, 'mode':'0600','owner':'_cecelia:_cecelia'},
        'release_directories_mode':'0750','release_owner':'root:_cecelia',
    }))
    inventory = ''.join(f'{digest(path.read_bytes())}  {path.relative_to(out)}\n'
                        for path in sorted(out.rglob('*')) if path.is_file()).encode()
    put(out / 'SHA256SUMS', inventory, 0o600)
    return digest(active)


def verify(root, revision):
    inventory = (root / 'SHA256SUMS').read_bytes()
    names = set()
    for line in inventory.decode().splitlines():
        match = re.fullmatch(r'([a-f0-9]{64})  ([a-zA-Z0-9_./-]+)', line)
        check(match, '发行目录格式不符')
        checksum, name = match.groups()
        relative = Path(name)
        check(name not in names and not relative.is_absolute() and '..' not in relative.parts
              and relative.as_posix() == name, '发行路径不符')
        names.add(name)
        file = root / relative
        check(not file.is_symlink() and digest(file.read_bytes()) == checksum, '发行内容已变化')
    paths = list(root.rglob('*'))
    check(all(not path.is_symlink() for path in paths) and names == {
        str(path.relative_to(root)) for path in paths if path.is_file() and path.name != 'SHA256SUMS'}, '发行清单不完整')
    contract = json.loads((root / 'contract/source-and-incumbent.json').read_bytes())
    check(contract['revision'] == revision and contract['source_archive_sha256'] == digest((root / 'source.tar').read_bytes())
          and (root / 'release/SOURCE_REVISION').read_bytes() == (revision + '\n').encode(), '发行版本不符')
    binding = contract.get('brain_image')
    if 'brain_image_inherited_from' in contract:
        check(binding == approved_binding(contract['brain_image_inherited_from'], {}), '继承镜像不符')
    elif 'brain_image' in contract:
        check_binding(binding)
        check(binding['lock_sha256'] == contract['source_sha256_by_path']['package-lock.json'],
              'Brain 镜像绑定与发行源码不符')
    final = RELEASES / revision
    for lane in ('launcher', 'probe'):
        profile = json.loads((root / 'contract' / ('expected-' + lane + '-profile.json')).read_bytes())
        inputs = check_profile(profile, final / lane, lambda p: (root / 'release' / p.relative_to(final)).read_bytes())
        check(manifest_image(inputs['poteto-qa-cases.json']) == (binding['image'] if binding else BRAIN_BASE),
              'Cecelia 验收镜像与发行合同不符')
    return digest(inventory)


def write_review(bundle, output, pin, identity, tools):
    check(set(tools) == {'inactive-install.py', 'qa-cutover.cjs'}, '复核工具不符')
    inventory = (bundle / 'SHA256SUMS').read_bytes()
    check(digest(inventory) == pin, '清单已变化')
    files = {**tools, 'SHA256SUMS':inventory,
             'IDENTITY.json':packed({k:identity[k] for k in ('pr','revision','version','run')})}
    for name in ('expected-probe-profile.json', 'expected-launcher-profile.json', 'source-and-incumbent.json'):
        files[name] = (bundle / 'contract' / name).read_bytes()
    report = {'phase':'pending_review', 'identity':identity, 'bundle_sha256':pin,
              'files':{name:digest(data) for name,data in files.items()}}
    output.mkdir(mode=0o700)
    try:
        for name,data in files.items():
            put(output / name, data, 0o600)
        put(output / 'REVIEW.json', packed(report), 0o600)
    except Exception:
        shutil.rmtree(output)
        raise
    return report


def official_identity(repo, revision, pr, run):
    def api(endpoint):
        return json.loads(subprocess.check_output(
            ['gh','api','repos/perfectuser21/cecelia/' + endpoint], timeout=45))
    pull = api(f'pulls/{pr}')
    check(api('git/ref/heads/main')['object']['sha'] == revision and pull['merged']
          and pull['base']['ref'] == 'main' and pull['merge_commit_sha'] == revision
          and all(pull[key]['repo']['full_name'] == 'perfectuser21/cecelia' for key in ('head','base')),
          '不是当前主线的已合并提交')
    head = pull['head']['sha']
    tree = git(repo, 'rev-parse', revision + '^{tree}').decode().strip()
    parent = git(repo, 'show', '-s', '--format=%P', revision).decode().strip()
    check(parent == pull['base']['sha'] and api('git/commits/' + head)['tree']['sha'] == tree,
          '主线与已验候选不一致')
    checks = api('commits/' + head + '/status')['statuses']
    for context in ('poteto/candidate', 'poteto/independent-e2e-v1'):
        check(next((s['state'] for s in checks if s['context'] == context), None) == 'success', '主线候选未验证')
    ci = api(f'actions/runs/{run}')
    check(ci['head_sha'] == revision and ci['event'] == 'push' and ci['head_branch'] == 'main'
          and ci['path'] == '.github/workflows/ci.yml' and ci['conclusion'] == 'success', '主线 CI 未通过')
    version = json.loads(git(repo, 'show', revision + ':packages/brain/package.json'))['version']
    return dict(pr=pr,run=run,head=head,parent=parent,revision=revision,tree=tree,version=version)


def check_image(binding, lock):
    image = binding['image']
    check(re.fullmatch('sha256:[a-f0-9]{64}', image) and binding['lock_sha256'] == lock, '镜像未绑定当前锁文件')
    info, = json.loads(subprocess.check_output(['docker','image','inspect',image], timeout=30))
    labels = info['Config']['Labels']
    check(info['Id'] == image and info['Os'] == 'linux' and info['Architecture'] == 'arm64'
          and labels['org.cecelia.qa.lock'] == lock and labels['org.cecelia.qa.base'] == binding['base'],
          '本机镜像与发行记录不符')


def compare_release(native, bundle, lock):
    # 原生组包决定全部文件。带锁定依赖时只允许两层清单的镜像及相应摘要不同。
    contract = 'contract/source-and-incumbent.json'
    def read(root, name):
        return json.loads((root / name).read_bytes())
    expected = read(native, contract)
    actual = read(bundle, contract)
    binding = actual.get('brain_image')
    incumbent_image = expected.get('brain_image', {}).get('image')
    if binding and 'brain_image_inherited_from' not in actual:
        # 主线重建默认继承已批准的镜像。显式换镜只替换该绑定，不继承原发行来源。
        expected.pop('brain_image_inherited_from', None)
        expected['brain_image'] = binding
    check(actual == expected, '发行源或现役记录不一致')
    if binding:
        check_image(binding, lock)
    exempt = {contract, 'SHA256SUMS'}
    for lane in ('probe','launcher'):
        cases = f'release/{lane}/poteto-qa-cases.json'
        profile = f'contract/expected-{lane}-profile.json'
        manifest = read(native, cases)
        if binding:
            check(manifest['image'] == (incumbent_image or binding['base']), '镜像基线不符')
            manifest['image'] = binding['image']
        check(read(bundle, cases) == manifest, '用例清单发生变化')
        target = read(native, profile)
        target['artifacts']['poteto-qa-cases.json'] = digest((bundle / cases).read_bytes())
        check(read(bundle, profile) == target, '发行配置发生变化')
        exempt.update((profile,cases))
    def hashes(root):
        return {str(p.relative_to(root)):digest(p.read_bytes()) for p in root.rglob('*')
                if p.is_file() and str(p.relative_to(root)) not in exempt}
    check(hashes(native) == hashes(bundle), '发行文件与主线不一致')


def review_kit(args, f1=None):
    repo, bundle, output = args.repo.resolve(), args.bundle.resolve(), args.output.resolve()
    check(os.geteuid() != 0 and not any(output.is_relative_to(p) for p in
          (bundle, RELEASES, AUTHORITY, ACTIVE.parent)), '仅允许普通用户生成隔离复核包')
    revision = args.revision
    pin = verify(bundle, revision)
    identity = official_identity(repo, revision, args.pr, args.run)
    old = incumbent(live(ACTIVE))
    runner = 'coding-runner.cjs'
    raw = git(repo, 'show', revision + ':' + MODULES + runner)
    check(raw == live(RELEASES.parent / 'fleet-worker' / runner), '现役 Worker 与主线不一致')
    with tempfile.TemporaryDirectory() as temp:
        native = Path(temp)
        previous = stage(repo, revision, args.npm_cache, native, f1=f1)
        compare_release(native, bundle, digest(git(repo, 'show', revision + ':package-lock.json')))
    templates = tool('qa_release_templates')
    tools = templates.render(identity, old.name, digest(raw))
    subprocess.run(['/usr/bin/python3', '-I', '-B', str(AUTHORITY / old.name / 'inactive-install.py'),
                    str(bundle), revision, pin, '--verify-only'], check=True)
    check(previous == digest(live(ACTIVE)) and pin == verify(bundle, revision), '复核期间输入变化')
    report = write_review(bundle, output, pin, identity, tools)
    print(json.dumps({'phase':report['phase'], 'revision':revision, 'bundle_sha256':pin}))


def cutover_command(revision, operation):
    allowed = {'status', 'staged', 'preflight', 'hold', 'apply', 'rollback', 'resume', 'attest'}
    check(SHA.fullmatch(revision) and operation in allowed, '需要逐 SHA 的原生发布操作')
    return ['/opt/homebrew/bin/node', str(AUTHORITY / revision / 'qa-cutover.cjs'), operation, revision]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    build = commands.add_parser('stage')
    review = commands.add_parser('review-kit', help='按主线生成待独立核准的材料，不安装、不签发')
    for command in (build, review):
        command.add_argument('revision')
        command.add_argument('repo', type=Path)
        command.add_argument('--npm-cache', type=Path, required=True)
        command.add_argument('--f1-pr', type=int, help='按当前主线上的开放候选核实 Brain F1 来源')
    build.add_argument('output', type=Path)
    build.add_argument('--brain-image', help='按当前提交的工作区锁文件构建的本机 Brain 依赖镜像 ID')
    review.add_argument('bundle', type=Path)
    review.add_argument('output', type=Path)
    review.add_argument('--pr', type=int, required=True)
    review.add_argument('--run', type=int, required=True)
    prepare = commands.add_parser('prepare')
    prepare.add_argument('revision')
    prepare.add_argument('bundle', type=Path)
    prepare.add_argument('approved_bundle_sha256')
    cutover = commands.add_parser('cutover')
    cutover.add_argument('revision')
    cutover.add_argument('action')
    args = parser.parse_args()
    f1 = (args.f1_pr, os.environ.pop('CECELIA_INTERNAL_TOKEN', None)) if getattr(args,'f1_pr',None) is not None else None
    os.umask(0o027)
    check(SHA.fullmatch(args.revision), '需要完整提交')
    if args.operation == 'stage':
        out = args.output.resolve()
        check(not any(out.is_relative_to(path) for path in (RELEASES, ACTIVE.parent, AUTHORITY)), 'stage 需要隔离目录')
        out.mkdir(mode=0o700)
        try:
            previous = stage(args.repo.resolve(), args.revision, args.npm_cache, out, brain_image=args.brain_image, f1=f1)
            result = verify(out, args.revision)
            # 用现役只读验包命令验证交接格式。生产安装只能调用新 SHA 的受保护入口。
            old = incumbent(live(ACTIVE))
            subprocess.run(['/usr/bin/python3', '-B', str(AUTHORITY/old.name/'inactive-install.py'),
                            str(out), args.revision, result, '--verify-only'], check=True)
        except Exception:
            shutil.rmtree(out)
            raise
        print(json.dumps({'revision':args.revision, 'bundle_sha256':result, 'expected_active':previous}))
    elif args.operation == 'review-kit':
        review_kit(args, f1)
    elif args.operation == 'prepare':
        check(DIGEST.fullmatch(args.approved_bundle_sha256), '缺少受保护发行摘要')
        subprocess.run(['/usr/bin/python3','-B',str(AUTHORITY/args.revision/'inactive-install.py'),
                        str(args.bundle.resolve()), args.revision, args.approved_bundle_sha256,'--install-inactive'], check=True)
    else:
        subprocess.run(cutover_command(args.revision, args.action), check=True)


if __name__ == '__main__':
    main()
