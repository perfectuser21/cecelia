import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

const entry = resolve(import.meta.dirname, '../../brain-image-retention/archive.py');
const run = (args, input) => spawnSync('python3', ['-I', ...args], { encoding: 'utf8', input });

function check(source) {
  const result = run(['-c', `
import hashlib, io, json, os, runpy, sys, tarfile, tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
host = runpy.run_path(sys.argv[1])
def rejects(fn, *args):
    try:
        fn(*args)
    except ValueError:
        return
    raise AssertionError("应拒绝该请求")
${source}
`, entry]);
  assert.equal(result.status, 0, result.stderr);
}

test('归档入口只接受固定请求，不可覆盖路径、命令、预算、部署或选择别名', () => {
  const request = {
    tag: 'cecelia-brain:1.2.3', id: 'sha256:' + 'a'.repeat(64),
    daemon_id: '12345678-1234-1234-1234-123456789abc',
  };
  for (const extra of [{ path: '/tmp' }, { command: 'true' }, { limit: 0 }, { deployment_id: 'x' },
    { tag: 'cecelia-brain:prev-1.2.3-0123456789ab' }, { tag: 'cecelia-brain:1.02.3' },
    { tag: 'cecelia-brain:1.2.3\n' }, { id: 'sha256:123' }, { daemon_id: '../' }]) {
    const result = run([entry], JSON.stringify({ ...request, ...extra }) + '\n');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /归档身份无效/);
  }
  assert.match(run([entry, '--root'], '{}\n').stderr, /不接受参数/);
  assert.match(run([entry], '{}\n{}\n').stderr, /归档请求无效/);
  assert.match(run([entry], '{"tag":"a","tag":"b"}\n').stderr, /重复键/);
});

test('根盘预留使用真实可用块和向上取整的告警边界，并在 save 前拒绝空间不足及路径替换', () => {
  check(`
unit = host['MIB']
disk = SimpleNamespace(f_frsize=unit, f_blocks=10200, f_bfree=2700, f_bavail=2500)
with tempfile.TemporaryDirectory() as tmp, patch('os.statvfs', return_value=disk):
    root = Path(tmp)
    host['budget'](root, 399 * unit)
    rejects(host['budget'], root, 400 * unit)
    with patch('subprocess.Popen') as launch:
        rejects(host['save'], root / 'unsafe', 'unused', 400 * unit)
        launch.assert_not_called()
    disk.f_blocks, disk.f_bfree, disk.f_bavail = 1000, 510, 510
    rejects(host['budget'], root)
    disk.f_bavail = 511
    rejects(host['budget'], root)
    (root / 'link').symlink_to(root)
    rejects(host['check_directory'], root / 'link')
`);
});

test('流式校验真实入口核对 OCI 索引、所有分支、清单关联、逐层摘要及归档尾部', () => {
  check(`
files = {}
def encode(data):
    return json.dumps(data).encode()
def blob(data):
    digest = hashlib.sha256(data).hexdigest()
    files['blobs/sha256/' + digest] = data
    return dict(digest='sha256:' + digest, size=len(data))
def name(item):
    return 'blobs/sha256/' + item['digest'][7:]
tag = 'cecelia-brain:1.2.3'
config = blob(b'{}')
layers = [blob(b'one'), blob(os.urandom(2 * host['MIB']))]
image = blob(encode(dict(schemaVersion=2, config=config, layers=layers)))
predicate = 'https://slsa.dev/provenance/v1'
other = blob(encode(dict(_type='https://in-toto.io/Statement/v1', predicateType=predicate,
                         subject=[dict(digest=dict(sha256=image['digest'][7:]))],
                         predicate=dict(buildDefinition={}))))
other.update(mediaType='application/vnd.in-toto+json', annotations={'in-toto.io/predicate-type': predicate})
proof_config = blob(encode(dict(os='unknown', architecture='unknown', config={},
                                rootfs=dict(type='layers', diff_ids=[other['digest']]))))
proof_config['mediaType'] = 'application/vnd.oci.image.config.v1+json'
media = 'application/vnd.oci.image.manifest.v1+json'
attestation = blob(encode(dict(schemaVersion=2, mediaType=media, config=proof_config, layers=[other])))
attestation.update(mediaType=media, annotations={'vnd.docker.reference.type': 'attestation-manifest',
                                                'vnd.docker.reference.digest': image['digest']})
index = blob(encode(dict(schemaVersion=2, manifests=[image, attestation])))
index['annotations'] = {'io.containerd.image.name': 'docker.io/library/' + tag, 'org.opencontainers.image.ref.name': '1.2.3'}
manifest = dict(RepoTags=[tag], Config=name(config), Layers=list(map(name,layers)))
files['manifest.json'] = encode([manifest])
files['index.json'] = encode(dict(schemaVersion=2, manifests=[index]))
files['oci-layout'] = encode(dict(imageLayoutVersion='1.0.0'))
request = dict(tag=tag, id=index['digest'])
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / 'image.tar.gz'
    def pack(entries):
        with tarfile.open(path, 'w:gz') as tar:
            for key, value in entries:
                header = tarfile.TarInfo(key)
                header.size = len(value)
                tar.addfile(header, io.BytesIO(value))
    verify = host['verify_image']
    pack(files.items())
    verify(path, request)
    rejects(verify, path, dict(request, tag='cecelia-brain:1.2.4'))
    rejects(verify, path, dict(request, id=image['digest']))
    for change in ({name(other): b'forged'}, {name(layers[1]): files[name(layers[1])][:-1] + bytes([files[name(layers[1])][-1] ^ 1])},
                   {'manifest.json': encode([dict(manifest, Layers=manifest['Layers'][::-1])])},
                   {'../bad': b'x'}):
        pack({**files, **change}.items())
        rejects(verify, path, request)
    pack([(k,v) for k,v in files.items() if k != name(other)])
    rejects(verify, path, request)
    pack([*files.items(), ('index.json', files['index.json'])])
    rejects(verify, path, request)
    pack(files.items())
    import gzip
    with gzip.open(path, 'ab') as stream:
        stream.write(b'more')
    rejects(verify, path, request)
`);
});

test('保存流超过上界或 docker 非零退出时均不能交付，即使 gzip 正常退出', () => {
  check(`
def pipe(script, output, limit):
    with patch.dict(host['save'].__globals__, DOCKER=[sys.executable, '-I', '-c', script], budget=lambda *_: None):
        host['save'](output, 'cecelia-brain:1.2.3', limit)
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    pipe('print("data")', root / 'ok', 4096)
    rejects(pipe, 'print("data");raise SystemExit(1)', root / 'bad', 4096)
    rejects(pipe, 'print("data")', root / 'short', 1)
    assert (root / 'short').stat().st_size == 0
`);
});

test('Docker 双描述符归档按唯一镜像核对内外证明，拒绝错绑和重算摘要的伪装镜像', () => {
  check(`
with tarfile.open(Path(sys.argv[1]).parents[1] / 'ci/__tests__/fixtures/docker-attestation.tar.gz') as tar:
    source = {m.name: tar.extractfile(m).read() for m in tar if m.isfile()}
def key(item):
    return 'blobs/sha256/' + item['digest'][7:]
def read(item):
    return json.loads(source[key(item)])
request = dict(tag='cecelia-brain:0.0.688955', id='sha256:ab37472ae584a576bd1841cc6c65bf1657b4f215da51a475614590d41ac668ff')
def trial(change=None):
    files = source.copy()
    index = json.loads(files['index.json'])
    root, extra = index['manifests']
    image, inner = read(root)['manifests']
    doc = read(extra)
    layer, = doc['layers']
    def replace(item, data):
        del files[key(item)]
        value = json.dumps(data).encode()
        item.update(size=len(value), digest='sha256:' + hashlib.sha256(value).hexdigest())
        files[key(item)] = value
    if change == '标签':
        extra['annotations'].update(root['annotations'])
    elif change == '错绑':
        extra['annotations']['io.containerd.manifest.subject'] = root['digest']
    elif change == '根类型':
        root['mediaType'] = extra['mediaType']
    elif change == '重复':
        index['manifests'].append(extra)
    elif change == '缺层':
        del files[key(layer)]
    elif change == '篡改':
        files[key(doc['config'])] = bytes(doc['config']['size'])
    elif change == '混入':
        files['blobs/sha256/' + hashlib.sha256(b'other').hexdigest()] = b'other'
    elif change == '无关镜像':
        replace(extra, read(image))
    elif change == '内容错绑':
        statement = read(layer)
        statement['subject'][0]['digest']['sha256'] = inner['digest'][7:]
        replace(layer, statement)
        config = read(doc['config'])
        config['rootfs']['diff_ids'] = [layer['digest']]
        replace(doc['config'], config)
        replace(extra, doc)
    elif change == '倒序':
        index['manifests'].reverse()
    files['index.json'] = json.dumps(index).encode()
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'image.tar.gz'
        with tarfile.open(path, 'w:gz') as tar:
            for name, data in files.items():
                member = tarfile.TarInfo(name)
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))
        host['verify_image'](path, request)
trial()
trial('倒序')
for change in ('标签', '错绑', '根类型', '重复', '缺层', '篡改', '混入', '无关镜像', '内容错绑'):
    rejects(trial, change)
`);
});

const isolatedArchive = `
import contextlib, signal
archive = host['archive']
unit = host['MIB']
request = dict(tag='cecelia-brain:1.2.3', id='sha256:' + 'a'*64)
disk = SimpleNamespace(f_frsize=unit, f_blocks=10200, f_bfree=2700, f_bavail=2500)
tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name)
base = root / 'release-v1'
base.mkdir()
target = base / ('1.2.3-' + 'a'*64)
archive.__globals__.update(ROOT=root, inspect=lambda _: 192*unit, check_directory=lambda _: None)
`;

test('容量不足时明确本轮缺口，同规模下一份不足不阻止已完成的回执', () => {
  check(isolatedArchive + `
def saved(path, tag, limit):
    path.write_bytes(b'image')
    disk.f_bfree -= 1
    disk.f_bavail -= 1
with patch('os.statvfs', return_value=disk), contextlib.redirect_stderr(io.StringIO()) as log:
    with patch('subprocess.Popen') as launch:
        try:
            archive(request)
        except ValueError as error:
            assert '归档盘余量不足' in str(error)
        else:
            raise AssertionError('容量不足仍继续归档')
        launch.assert_not_called()
    assert 'phase=current' in log.getvalue(), log.getvalue()
    assert 'available_bytes=419430400 required_bytes=420478976 shortfall_bytes=1048576' in log.getvalue(), log.getvalue()
    assert not list(base.iterdir())
    disk.f_bfree += 1
    disk.f_bavail += 1
    archive.__globals__.update(save=saved, verify=lambda *_: request)
    with contextlib.redirect_stderr(io.StringIO()) as forecast, contextlib.redirect_stdout(io.StringIO()) as out:
        assert archive(request) == request
    assert out.getvalue() == ''
    assert 'phase=next available_bytes=419430400 required_bytes=420478976 shortfall_bytes=1048576' in forecast.getvalue(), forecast.getvalue()
    assert (target / 'image.tar.gz').read_bytes() == b'image'
`);
});

test('真实中断只清理本轮未提交的 staging，保留其他目录和已提交归档', () => {
  check(isolatedArchive + `
disk.f_blocks = 9000
other = base / '.pending-other'
other.mkdir()
(other / 'keep').write_bytes(b'keep')
def interrupt():
    (root / 'sent').touch()
    os.kill(os.getpid(), sig)
def partial(path, *_):
    path.write_bytes(b'partial')
    if not committed:
        interrupt()
def sync(fd):
    if target.exists():
        interrupt()
for sig, committed in [(signal.SIGTERM, False), (signal.SIGHUP, False), (signal.SIGINT, False), (signal.SIGTERM, True)]:
    if os.fork() == 0:
        try:
            archive.__globals__.update(save=partial, verify=lambda *_: request)
            with patch('os.statvfs', return_value=disk), patch('os.fsync', sync):
                archive(request)
        except BaseException:
            os._exit(1)
        os._exit(0)
    _, status = os.wait()
    assert status != 0 and (root / 'sent').exists()
    (root / 'sent').unlink()
    assert (other / 'keep').read_bytes() == b'keep'
    assert set(base.iterdir()) == ({other, target} if committed else {other}), list(base.iterdir())
    if committed:
        assert (target / 'image.tar.gz').read_bytes() == b'partial'
`);
});

test('可用块为零时仍拒绝归档并计入补足预留的缺口', () => {
  check(isolatedArchive + `
disk.f_blocks, disk.f_bfree, disk.f_bavail = 1000, 200, 0
with patch('os.statvfs', return_value=disk), contextlib.redirect_stderr(io.StringIO()) as log:
    rejects(archive, request)
    assert 'phase=current available_bytes=0 required_bytes=420478976 shortfall_bytes=957349888' in log.getvalue(), log.getvalue()
    assert not list(base.iterdir())
`);
});
