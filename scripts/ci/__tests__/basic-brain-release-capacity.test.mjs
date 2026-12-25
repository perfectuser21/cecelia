import { candidateFixture } from './helpers/brain-candidate-runtime.fixture.mjs';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { US_MACHINE_ID, selectImages } from '../../brain-image-retention/policy.mjs';
import { createStore } from '../../brain-image-retention/storage.mjs';
import { retiredImages, restoreCapacity } from '../../brain-image-retention/release-capacity.mjs';

const id = n => 'sha256:' + n.toString(16).padStart(64, '0');
const sha = n => n.toString(16).padStart(40, '0');
const tag = n => 'cecelia-brain:1.0.' + n;

function fixture() {
  const time = minutes => new Date(Date.now() - 60000 * minutes).toISOString();
  const owner = { pid: 45, start: '101', ino: 99, dev: 40 };
  const request = { deployment_id: randomUUID(), version: '1.0.11', git_sha: sha(11) };
  const previous = { id: id(10), git_sha: sha(10), tags: [tag(10), 'cecelia-brain:latest'] };
  const pending = { deployment_id: request.deployment_id, request, release_owner: owner, previous, begun_at: time(1) };
  const row = { request, release_owner: owner, previous, receipt: null };
  const numbers = [10,9,8,7,6,5,4,3,2,1];
  const successes = numbers.map(n => ({ deployment_id: randomUUID(), image_id: id(n), git_sha: sha(n),
    version: '1.0.' + n, confirmed_at: time(20 - n), outcome: 'success' }));
  const ledger = { schema_version: 1, generation: 42, pending, successes };
  const snapshot = { machine_registry_id: US_MACHINE_ID, daemon_id: randomUUID(), docker_root_dir: '/mnt/openclaw_data/docker',
    volume_dev: 10, observed_at: time(0), disk: { total_bytes: 100 * 2 ** 30, available_bytes: 4 * 2 ** 30 },
    images: numbers.map(n => ({ id: id(n), tags: [tag(n)], git_sha: sha(n), digests: ['cecelia-brain@' + id(n)], created_at: time(60) })),
    containers: [{ id: 'a'.repeat(64), image_id: id(10), name: '/cecelia-node-brain', running: true, source: tag(10) }] };
  return { snapshot, ledger, row, request, owner, eligible: () => retiredImages(snapshot, ledger, row, request, owner).map(x => x.tag) };
}

test('发布仅挑过往成功且确已退役的版本，定时策略仍拒绝在途和未满一天的镜像', () => {
  const f = fixture();
  assert.deepEqual(f.eligible(), [1,2,3,4,5].map(tag));
  assert.throws(() => selectImages(f.snapshot, f.ledger), /DEPLOYMENT_PENDING/);
  assert.deepEqual(selectImages(f.snapshot, { ...f.ledger, pending: null }), []);
  f.snapshot.images.find(x => x.id === id(1)).tags = [tag(11)];
  f.ledger.successes.at(-1).version = '1.0.11';
  assert.ok(!f.eligible().includes(tag(11)));
  const images = f.snapshot.images;
  images.push({ ...images[0], id: id(12), tags: [tag(12)] });
  f.ledger.successes[2].version = '1.0.9';
  assert.ok(!f.eligible().includes(tag(5)), '最近五个不同成功版本');
  assert.ok(!f.eligible().includes(tag(8)), '最近五个数字版本');
});

test('同版本重建后上个现役只剩精确 prev 仍可识别，其他 prev 拒绝', () => {
  const f = fixture();
  f.request.version = '1.0.10';
  f.snapshot.images[0].tags = ['cecelia-brain:prev-1.0.10-' + sha(10).slice(0, 12)];
  assert.equal(f.eligible()[0], tag(1));
  f.snapshot.images[0].tags = ['cecelia-brain:prev-1.0.10-aaaaaaaaaaaa'];
  assert.throws(f.eligible, /RELEASE_IDENTITY_CHANGED/);
});

test('同版错 ID、错 SHA、别名、外部摘要、prev 和所有容器引用均受保护', () => {
  for (const change of [
    (image, f) => { f.ledger.successes.at(-1).image_id = id(100); },
    image => { image.git_sha = sha(12); },
    image => image.tags.push('cecelia-brain:latest'),
    image => image.tags.push('cecelia-brain:blue-fallback'),
    image => image.tags.push('other:one'),
    image => image.digests.push('other@' + image.id),
    image => { image.tags = ['cecelia-brain:prev-1.0.1-000000000000']; },
    (image, f) => f.snapshot.containers.push({ id: 'b'.repeat(64), name: '/stopped', running: false, image_id: image.id, source: 'alias' }),
    (image, f) => f.snapshot.containers.push({ id: 'b'.repeat(64), name: '/old', running: true, image_id: id(8), source: tag(1) }),
  ]) {
    const f = fixture();
    change(f.snapshot.images.at(-1), f);
    assert.deepEqual(f.eligible(), [2,3,4,5].map(tag));
  }
});

test('标签重指后仍保护停止容器的 Docker Hub 标签和带摘要引用', () => {
  for (const registry of ['docker.io/', 'index.docker.io/', '']) {
    for (const namespace of ['', 'library/']) {
      for (const digest of ['', '@' + id(8)]) {
        const f = fixture();
        const source = registry + namespace + tag(3) + digest;
        f.snapshot.containers.push({ id: 'b'.repeat(64), name: '/old', running: false, image_id: id(8), source });
        assert.deepEqual(f.eligible(), [1,2,4,5].map(tag), source);
      }
    }
  }
});

test('外部身份不能顶替 pending，清理在途、回退、收账或锁持有人变化均拒绝', () => {
  for (const change of [
    f => { f.ledger.pending.deployment_id = randomUUID(); },
    f => { f.ledger.pending.request = { ...f.request, git_sha: sha(15) }; },
    f => { f.ledger.pending.release_owner = { ...f.owner, start: '200' }; },
    f => { f.row.request = { ...f.request, version: '1.0.15' }; },
    f => { f.row.previous = { ...f.row.previous, id: id(8) }; },
    f => { f.row.receipt = {}; },
    f => { f.ledger.pending.target_image_id = id(1); },
    f => { f.ledger.pending.recovering = true; },
    f => { f.ledger.cleanup_run_id = randomUUID(); },
    f => { f.snapshot.containers[0].image_id = id(9); },
    f => f.snapshot.containers.push({ name: '/cecelia-bluegreen-sidecar', running: true, source: 'sidecar' }),
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.eligible, /RELEASE_/);
  }
});

async function scenario(t) {
  const f = fixture();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'release-space-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore(root);
  await store.withLock(async lease => {
    await store.save('ledger.json', f.ledger, lease);
    await store.save('deployment-' + f.request.deployment_id + '.json', f.row, lease);
  });
  const events = [];
  const docker = {
    snapshot: async () => structuredClone(f.snapshot),
    absent: async image => !f.snapshot.images.some(x => x.id === image),
    async removeArchivedTag(image, lease) {
      await lease.assertHeld();
      assert.equal((await store.read('release-archive.json')).archive.id, image.id);
      events.push('rm ' + image.tag);
      f.snapshot.images = f.snapshot.images.filter(x => x.id !== image.id);
    },
  };
  const input = { store, docker, request: f.request, owner: () => ({ ...f.owner }),
    archive(image) { events.push('save ' + image.tag); return { ...image, bytes: 1024, sha256: 'a'.repeat(64) }; },
    measure() {
      events.push('df');
      return { shortfall_bytes: Math.max(0, f.snapshot.images.length - 8) };
    },
  };
  return { ...f, events, input, execute: () => restoreCapacity(input) };
}

test('锁内每份已验证归档后先复测，逐份精确移除再测，够用即停，重入不重复', async t => {
  const f = await scenario(t);
  await f.execute();
  assert.deepEqual(f.events, ['df', 'save ' + tag(1), 'df', 'rm ' + tag(1), 'df', 'save ' + tag(2), 'df', 'rm ' + tag(2), 'df']);
  assert.equal((await f.input.store.read('archive-' + id(1).slice(7) + '.json')).status, 'removed');
  await f.execute();
  assert.equal(f.events.filter(x => x.startsWith('rm')).length, 2);
});

test('归档回执不符、中途新增引用、空间恢复或锁失权均不移除', async t => {
  for (const change of [
    (f, proof) => { proof.id = id(2); },
    (f, proof) => { proof.sha256 = 'bad'; },
    (f, proof) => { proof.bytes = 0; },
    f => { f.snapshot.images.at(-1).tags.push('other:alias'); },
    f => { f.owner.start = 'disowned'; },
    f => { f.snapshot.images.splice(4, 2); },
  ]) {
    const f = await scenario(t);
    const archive = f.input.archive;
    f.input.archive = image => { const proof = archive(image); change(f, proof); return proof; };
    const result = await f.execute().then(() => 'ok', error => error.code);
    assert.equal(result === 'ok', f.input.measure().shortfall_bytes === 0);
    assert.equal(f.events.some(x => x.startsWith('rm')), false);
  }
});

test('丢失删除回执后只读回，列表遗漏与 inspect 不一致不允许签收', async t => {
  const f = await scenario(t);
  const remove = f.input.docker.removeArchivedTag;
  f.input.docker.removeArchivedTag = async (...args) => { await remove(...args); throw Error('lost'); };
  await assert.rejects(f.execute(), /lost/);
  f.input.docker.absent = async () => false;
  await assert.rejects(f.execute(), /RELEASE_DELETE_UNCONFIRMED/);
  f.input.docker.absent = async () => true;
  f.input.measure = () => ({ shortfall_bytes: 0 });
  await f.execute();
  assert.equal(f.events.filter(event => event.startsWith('rm')).length, 1);
});

test('CLI 不接受外部额度、路径、命令或无真实锁的部署 ID', () => {
  const args = [randomUUID(), '1.0.1', sha(1), ''];
  for (const extra of [[], ['100000000'], ['--root', '/tmp'], ['--command', 'true']]) {
    const result = spawnSync(process.execPath, ['scripts/brain-image-retention/release-archive.mjs', ...args, ...extra], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /RELEASE_OWNER_UNKNOWN/);
  }
});

test('源码导出读完尾部填充，保留 Git 和解包失败', t => {
  const f = candidateFixture(t);
  const git = spawnSync('which', ['git'], {encoding:'utf8'}).stdout.trim();
  writeFileSync(join(f.dir, 'bin/git'), `#!/bin/bash
set -e
if [[ "$3" != archive ]]; then exec "${git}" "$@"; fi
"${git}" "$@"
if [[ "$EXPORT_ERROR" == git ]]; then exit 37; fi
exec python3 -c 'import os,signal,time
signal.signal(signal.SIGPIPE,signal.SIG_DFL)
time.sleep(.1)
os.write(1,bytes(1024*1024))'
`, {mode:0o755});
  const build = () => f.run('bash scripts/brain-build.sh');
  const ok = build();
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.equal(f.state('mac-studio').source, 'frozen-source');
  f.env.EXPORT_ERROR = 'git';
  assert.equal(build().status, 37);
  writeFileSync(join(f.dir, 'bin/tar'), '#!/bin/sh\ncat >/dev/null\nexit 38\n', {mode:0o755});
  delete f.env.EXPORT_ERROR;
  assert.equal(build().status, 38);
  assert.equal(f.commands().filter(a => a.includes('load')).length, 1);
});

for (const [fault, samples] of [
  ['构建前仅差一字节', {MAC_BEFORE:'5242881'}],
  ['构建占盘后不足', {MAC_AFTER:'5242880'}],
  ['设备变化', {FAULT:'device-change'}],
  ['构建后容量未知', {MAC_AFTER:'invalid'}],
]) test('美国导入前拒绝候选盘' + fault, t => {
  const f = candidateFixture(t);
  Object.assign(f.env, {ENV_REGION:'us', DB_BYTES:'512', ...samples});
  const before = f.state('local');
  const result = f.run('bash scripts/brain-build.sh');
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.deepEqual(f.state('local'), before);
  assert.ok(!f.commands().some(a => a.includes('save') || a.includes('load') || a[0] === 'tag' ||
    a.includes('dial-stdio') || a.includes('/run/cecelia-docker-data')));
  assert.equal(f.commands().some(a => a.includes('build')), !samples.MAC_BEFORE);
  if (samples.FAULT || samples.MAC_AFTER === 'invalid') assert.doesNotMatch(result.stderr, /mac_capacity/);
  else assert.match(result.stderr, /mac_capacity/);
  if (samples.MAC_BEFORE) assert.match(result.stderr, /"shortfall_bytes":"1"/);
});

test('候选盘空间恢复后新请求重测，导入一次且快照前复核两盘', t => {
  const f = candidateFixture(t);
  Object.assign(f.env, {ENV_REGION:'us', MAC_AFTER:'0'});
  assert.equal(f.run('bash scripts/brain-build.sh').status, 1);
  delete f.env.MAC_AFTER;
  f.env.STAGING_REQUEST_ID = f.env.REQUEST = randomUUID();
  const result = f.run('bash scripts/staging-deploy.sh');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.commands().filter(a => a.includes('load')).length, 1);
  assert.equal(f.commands().filter(a => a.join(' ') === 'exec cecelia-node-brain df -Pk').length, 2);
  assert.ok(f.commands().some(a => a.includes('e'.repeat(64)) && a.includes('df')));
  assert.equal(f.state('mac-studio').snapshotRestored, true);
  assert.equal(f.receipt().request_id, f.env.REQUEST);
  assert.equal(f.receipt().status, 'success');
});

test('共享层空间尚未释放时按实测缺口逐份核验，禁止预支回收量', async t => {
  const f = await scenario(t);
  let samples = 0;
  f.input.measure = () => ({shortfall_bytes: ++samples < 4 ? 1 : 0});
  await f.execute();
  assert.deepEqual(f.events, ['save ' + tag(1), 'rm ' + tag(1), 'save ' + tag(2)]);
  assert.equal(samples, 4);
});

test('并行用盘耗尽正式快照余量时不导出', t => {
  const f = candidateFixture(t);
  f.env.ENV_REGION = 'us';
  const build = f.run('bash scripts/brain-build.sh');
  assert.equal(build.status, 0, build.stderr);
  f.env.MAC_SNAPSHOT = '0';
  const stage = f.run('set -euo pipefail; SCRIPT_DIR="$PWD/scripts"; ROOT_DIR="$PWD"; source scripts/lib/brain-staging.sh; brain_release_lock; stage_candidate "$EXPECTED_SHA" "$IMAGE" 1.0.0');
  assert.equal(stage.status, 1, stage.stderr);
  assert.equal(f.receipt().phase, 'disk-budget');
  assert.ok(!f.commands().some(a => a.some(arg => arg.includes('pg_dump'))));
});

async function failedFixture(t) {
  const f = await scenario(t);
  const { store } = f.input;
  const failures = [];
  const ago = ms => new Date(Date.now() - ms).toISOString();
  for (const [i, success] of f.ledger.successes.entries()) {
    const { deployment_id, version, git_sha } = success;
    const previous = { id: id(10), git_sha: sha(10), tags: [tag(10)] };
    const request = { deployment_id, version, git_sha };
    success.actor = 'brain-deploy:us-vps';
    success.business_readback = { protocol: 'brain-release-readback/v1', status: 'passed',
      container_id: 'a'.repeat(64), task_count: 1, task_sample_sha256: 'b'.repeat(64),
      scope: 'read_only', external_services: 'not_evaluated' };
    const save = row => store.withLock(lease => store.save('deployment-' + row.request.deployment_id + '.json', row, lease));
    await save({ request, previous, receipt: success });
    if (i < 8) continue;
    const failed = { ...request, deployment_id: randomUUID() };
    const start = Date.parse(ago(i * 12000000));
    const image = { id: id(i + 100), git_sha, tags: [], digests: [], created_at: new Date(start + 60000).toISOString() };
    f.snapshot.images.push(image);
    const row = { request: failed, previous, receipt: { deployment_id: failed.deployment_id, outcome: 'recovered',
      image_id: previous.id, version: '1.0.10', git_sha: previous.git_sha, actor: success.actor,
      confirmed_at: new Date(start + 120000).toISOString() } };
    await save(row);
    const candidate = 'cecelia-brain:candidate-' + git_sha + '-' + randomUUID();
    const log = { start, end: start + 110000, text: `[deploy-webhook] starting at ${new Date(start).toISOString()}
[deploy-webhook] cmd: bash /root/cecelia/scripts/deploy-local.sh main
[deploy-webhook] cwd: /root/cecelia
DEPLOY_ORDER_ACCEPTED
🔎 SHA 对账：origin/main=${git_sha} 生产=${previous.git_sha} → 不等，强制走 Brain 部署
DEPLOY_ORDER_ACCEPTED
=== Building cecelia-brain:${version} (from origin/main) ===
  GIT_SHA=${git_sha}
BUILD_TIMING {"phase":"image_build","event":"begin","sha":"${git_sha}"}
#52 exporting manifest list ${image.id} 0.0s done
#52 naming to docker.io/library/${candidate} done
#52 DONE 10.8s
BUILD_TIMING {"phase":"image_build","event":"completed","sha":"${git_sha}","duration_seconds":37}
[release] us_available_bytes=7469379584 required_bytes=5883159695
BUILD_TIMING {"phase":"image_transfer","event":"begin","sha":"${git_sha}"}
Loaded image ID: ${image.id}
BUILD_TIMING {"phase":"image_transfer","event":"completed","sha":"${git_sha}","duration_seconds":51}

=== Build complete ===
  cecelia-brain:${version}
  cecelia-brain:latest
  Size: 1.97GB

Docker盘不足以安全恢复候选快照或容量非法
[staging-timing] request=${randomUUID()} sha=${git_sha} phase=cleanup duration_ms=3540
Untagged: ${candidate}
Deleted: ${image.id}
` };
    failures.unshift({ image, row, log, save, success });
  }
  f.ledger.generation = 27;
  await store.withLock(lease => store.save('ledger.json', f.ledger, lease));
  f.input.evidence = { logs: () => failures.map(x => x.log), source: () => true };
  f.input.docker.removeFailed = async (image, lease) => {
    await lease.assertHeld();
    assert.deepEqual((await store.read('release-archive.json')).failed, image);
    f.events.push(image.id);
    f.snapshot.images = f.snapshot.images.filter(x => x.id !== image.id);
  };
  f.input.measure = () => {
    f.events.push('df');
    return { shortfall_bytes: Number(f.snapshot.images.length > 11) };
  };
  return { ...f, failures };
}

test('验收失败副本按实测缺口优先逐份移除，不归档、不预支、不重删', async t => {
  const f = await failedFixture(t);
  await f.execute();
  assert.deepEqual(f.events, ['df', 'df', id(109), 'df']);
  await f.execute();
  assert.equal(f.events.filter(x => x === id(109)).length, 1);
});

test('验收失败副本释放延迟按实际读数继续，竞争方不采样，未知结果只查证', async t => {
  const f = await failedFixture(t);
  await f.input.store.withLock(() => assert.rejects(f.execute(), /IMAGE_RETENTION_BUSY/));
  assert.deepEqual(f.events, []);
  f.input.measure = () => {
    f.events.push('df');
    return { shortfall_bytes: Number(f.snapshot.images.length > 10) };
  };
  const remove = f.input.docker.removeFailed;
  f.input.docker.removeFailed = async (...args) => {
    await remove(...args);
    throw new Error('lost');
  };
  await assert.rejects(f.execute(), /lost/);
  f.input.docker.absent = async () => false;
  await assert.rejects(f.execute(), /RELEASE_DELETE_UNCONFIRMED/);
  f.input.docker.absent = async image => !f.snapshot.images.some(x => x.id === image);
  f.input.docker.removeFailed = remove;
  await f.execute();
  assert.deepEqual(f.events, ['df', 'df', id(109), 'df', 'df', 'df', id(108), 'df']);
});

test('验收失败副本在复核时失权、证据改变或新引用均不得移除', async t => {
  for (const change of [
    f => { f.owner.start = '999'; },
    f => { f.failures[0].log.text += 'switch\n'; },
    f => { f.failures[0].image.tags.push('alias:live'); },
    f => { f.snapshot.containers[0].source = 'index.docker.io/library/' + tag(1); },
  ]) {
    const f = await failedFixture(t);
    const snapshot = f.input.docker.snapshot;
    let n = 0;
    f.input.docker.snapshot = () => {
      if (++n === 2) change(f);
      return snapshot();
    };
    await assert.rejects(f.execute(), /CANDIDATE_CHANGED|RELEASE_/);
    assert.deepEqual(f.events, ['df']);
  }
});

test('验收失败副本拒绝伪造、缺证、复用、成功和回退、别名、未满一天及在途', async t => {
  const f = await failedFixture(t);
  const [first, second] = f.failures;
  second.image.tags.push('other:tag');
  f.input.archive = () => { throw new Error('archive only'); };
  const stopped = { id: 'b'.repeat(64), running: false, name: '/stopped', image_id: id(6), source: 'other' };
  for (const change of [
    x => x.image.digests.push('repo@' + x.image.id),
    x => { x.image.git_sha = sha(99); },
    x => { x.image.created_at = new Date().toISOString(); },
    x => { x.image.tags.push('cecelia-brain:blue-fallback'); },
    x => { f.input.inFlight = x.image.id; },
    x => f.snapshot.containers.push({ ...stopped, image_id: x.image.id }),
    x => f.snapshot.containers.push({ ...stopped, source: x.image.id.slice(7) }),
    x => f.snapshot.containers.push({ ...stopped, source: 'other@' + x.image.id }),
    () => f.snapshot.containers.push({ ...stopped, source: 'index.docker.io/library/' + tag(1) }),
    x => { x.log.text = x.log.text.replace('Loaded image ID:', 'switch'); },
    x => { x.log.text = x.log.text.replace('phase=cleanup', 'phase=switch'); },
    x => { x.log.text = x.log.text.replace('Docker盘不足', '未知'); },
    x => { x.log.text = x.log.text.replace('Deleted:', 'Loaded image ID:'); },
    x => { x.log.text = x.log.text.replace('exporting manifest list ' + x.image.id, 'exporting manifest list ' + id(15)); },
    x => { x.log.text = x.log.text.replace('DEPLOY_ORDER_ACCEPTED', '生产切换'); },
    x => { x.log.text = x.log.text.replace('origin/main=' + sha(1), 'origin/main=' + sha(3)); },
    x => { f.input.evidence.logs = () => [x.log, x.log]; },
    () => { f.input.evidence.source = () => false; },
    x => { x.row.receipt.image_id = x.image.id; },
    x => { x.row.receipt.confirmed_at = new Date().toISOString(); },
    x => { x.row.target_image_id = x.image.id; },
    x => { x.row.previous.id = x.image.id; },
    x => { x.row.receipt.outcome = 'success'; },
    x => { x.row.request.version = '1.0.10'; },
    x => { x.row.receipt = null; },
  ]) {
    const x = structuredClone({ image: first.image, log: first.log, row: first.row });
    const evidence = f.input.evidence;
    f.input.evidence = { ...evidence, logs: () => [x.log] };
    f.snapshot.images[f.snapshot.images.indexOf(first.image)] = x.image;
    change(x);
    await first.save(x.row);
    await assert.rejects(f.execute(), /archive only/, String(change));
    f.snapshot.images[f.snapshot.images.indexOf(x.image)] = first.image;
    f.snapshot.containers.splice(1);
    f.input.evidence = evidence;
    delete f.input.inFlight;
  }
  await first.save(first.row);
  await f.execute();
  assert.deepEqual(f.events.filter(x => x !== 'df'), [id(109)]);
});
