import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { activatePotetoQaRelease, createPotetoQaCaseRegistry, casePin, selectProtectedCase } from './poteto-qa-cases.mjs';

const require = createRequire(import.meta.url);
const { loadCodingLauncher, verifiedLauncher } = require('./coding-runner.cjs');

const roots = [];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const taskId = '5aca0f07-86ee-41f8-9737-e291591612b1';
const criterion = '独立登记入口真实执行固定 fixture';
const candidateRevision = '9'.repeat(40);

function setup(getuid = process.getuid, base = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(base, '.poteto-qa-cases-'));
  roots.push(root);
  fs.chmodSync(root, 0o700);
  const fixture = path.join(root, 'case.sh');
  fs.writeFileSync(fixture, 'printf registered-case\\n', { mode: 0o600 });
  const registry = createPotetoQaCaseRegistry({ root: path.join(root, 'registrations'), getuid,
    ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false });
  const request = { repo: 'perfectuser21/cecelia', task_id: taskId, criterion,
    candidate_revision: candidateRevision, case_id: 'registered-case',
    argv: ['bash', '/poteto-qa-case'], fixture };
  return { fixture, registry, request, root };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Poteto 独立用例登记', () => {
  it('新 Markdown 标题标准无需人工登记，自动执行的用例绑定原任务与候选', () => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const criterion = '独立验收：README.md 新增可见标题「部署验证」';
    const image = 'sha256:' + 'a'.repeat(64);
    const binding = { task_id: taskId, candidate_revision: candidateRevision };
    const selected = selectProtectedCase(repo, criterion, image, binding);
    expect(selected).toMatchObject({ id: 'protected-markdown-heading-added-v1',
      criterion, argv: ['node', '/poteto-qa-case'], recipe: { mode: 'red-green', image } });
    expect(casePin(selected)).not.toBe(casePin(selectProtectedCase(repo, criterion, image,
      { ...binding, candidate_revision: '8'.repeat(40) })));
    expect(selectProtectedCase(repo, criterion, image)).toBeUndefined();
    expect(selectProtectedCase(repo, criterion.replace('README.md', '../README.md'), image, binding)).toBeUndefined();
  });

  it.each([
    ['# 目标标题\n', 0],
    ['正文没有目标。\n', 1],
    ['<!--\n# 目标标题\n-->\n', 1],
    ['```md\n# 目标标题\n```\n', 1],
    ['# 目标标题\n# 目标标题\n', 0],
    ['<script>\n\n# 目标标题\n</script>\n', 125],
  ])('固定用例按可见标题判断，快照 %j 的退出码为 %s', (contents, expected) => {
    const { root } = setup();
    fs.writeFileSync(path.join(root, 'README.md'), contents);
    const caseItem = selectProtectedCase('perfectuser21/zenithjoy-toonflow',
      '独立验收：README.md 新增可见标题「目标标题」', 'sha256:' + 'a'.repeat(64),
      { task_id: taskId, candidate_revision: candidateRevision });
    const observed = spawnSync(process.execPath, ['-'], { cwd: root, input: caseItem.fixtureBytes });
    expect(observed.status).toBe(expected);
  });

  it.each(['perfectuser21/zenithjoy-workspace', 'perfectuser21/zenithjoy-toonflow'])('按仓库 %s 隔离同任务同提交的独立用例', repo => {
    const { registry, request } = setup();
    const workspace = { ...request, repo };
    const { task_id, criterion, candidate_revision } = request;
    const key = { repo: workspace.repo, task_id, criterion, candidate_revision };
    registry.register(request);
    expect(() => registry.read(key)).toThrow('poteto_qa_case_unknown');
    const entry = registry.register(workspace);
    expect(registry.read(key)).toEqual(entry);
    expect(entry.registration.repo).toBe(workspace.repo);
    expect(() => registry.read({ ...key, repo: 'another/zenithjoy-toonflow' }))
      .toThrow('poteto_qa_case_request_invalid');
  });

  it('拒绝非 root 写入且不创建登记目录', () => {
    const { registry, request } = setup(() => process.getuid() + 1);
    expect(() => registry.register(request)).toThrow('poteto_qa_case_unauthorized');
    expect(fs.existsSync(registry.root)).toBe(false);
  });

  it('从实际 fixture 登记并按四元组读回，重复登记幂等', () => {
    const { fixture, registry, request } = setup();
    const written = registry.register(request);
    const read = registry.read({ repo: request.repo, task_id: taskId, criterion,
      candidate_revision: candidateRevision });

    expect(read).toEqual(written);
    expect(read.case.fixture_sha256).toBe(sha256(fs.readFileSync(fixture)));
    expect(read.registration).toMatchObject({ repo: request.repo, task_id: taskId, criterion,
      candidate_revision: candidateRevision, case_id: request.case_id,
      case_pin: { kind: 'sha256' } });
    expect(registry.register(request)).toEqual(written);
  });

  it('精确登记固定 PostgreSQL 镜像，签入用例 pin 并拒绝同键更换', () => {
    const { registry, request } = setup();
    const runtime = { profile: 'postgres-1g', image: 'sha256:' + 'a'.repeat(64) };
    const pg = registry.register({ ...request, runtime });
    const key = { repo: request.repo, task_id: taskId, criterion, candidate_revision: candidateRevision };
    expect(registry.read(key).case.runtime).toEqual(runtime);
    const { id, argv, fixture_sha256 } = pg.case;
    expect(pg.registration.case_pin.value).toBe(sha256(JSON.stringify([
      id, argv, fixture_sha256, [runtime.profile, runtime.image],
    ])));
    expect(() => registry.register({ ...request, runtime: { ...runtime, image: 'sha256:' + 'b'.repeat(64) } }))
      .toThrow('poteto_qa_case_conflict');

    const entryFile = path.join(registry.root, pg.key, pg.generation, 'entry.json');
    pg.case.runtime.image = 'sha256:' + 'b'.repeat(64);
    fs.writeFileSync(entryFile, JSON.stringify(pg));
    expect(() => registry.read(key)).toThrow('poteto_qa_case_entry_invalid');
  });

  it.each([
    null,
    { profile: 'postgres-1g', image: 'image:latest' },
    { profile: 'unbounded', image: 'sha256:' + 'a'.repeat(64) },
    { profile: 'postgres-1g', image: 'sha256:' + 'a'.repeat(64), memory: '32g' },
  ])('拒绝不受支持的隔离配置 %j', runtime => {
    const { registry, request } = setup();
    expect(() => registry.register({ ...request, runtime })).toThrow('poteto_qa_case_request_invalid');
    expect(fs.existsSync(registry.root)).toBe(false);
  });

  it('按字段值读回，不依赖合法 JSON 的字段顺序', () => {
    const { registry, request } = setup();
    registry.register(request);
    const reordered = { candidate_revision: candidateRevision, criterion,
      task_id: taskId, repo: request.repo };

    expect(registry.read(reordered).registration).toMatchObject(reordered);
  });

  it('发布的登记树允许独立 Worker 组只读但不允许组写', () => {
    const { registry, request } = setup();
    const written = registry.register(request);
    const keyRoot = path.join(registry.root, written.key);

    expect(fs.statSync(registry.root).mode & 0o777).toBe(0o750);
    expect(fs.statSync(keyRoot).mode & 0o777).toBe(0o750);
    expect(fs.statSync(path.join(keyRoot, written.generation)).mode & 0o777).toBe(0o750);
    expect(fs.statSync(written.case.fixture).mode & 0o777).toBe(0o640);
    expect(fs.statSync(path.join(keyRoot, written.generation, 'entry.json')).mode & 0o777).toBe(0o640);
    expect(fs.statSync(path.join(keyRoot, 'current')).mode & 0o777).toBe(0o640);
  });

  it('重复登记会把旧版 root-only generation 收敛为 Worker 只读', () => {
    const { registry, request } = setup();
    const written = registry.register(request);
    const keyRoot = path.join(registry.root, written.key);
    const generation = path.join(keyRoot, written.generation);
    fs.chmodSync(generation, 0o700);
    fs.chmodSync(written.case.fixture, 0o600);
    fs.chmodSync(path.join(generation, 'entry.json'), 0o600);
    fs.chmodSync(path.join(keyRoot, 'current'), 0o600);

    expect(registry.register(request)).toEqual(written);
    expect(fs.statSync(generation).mode & 0o777).toBe(0o750);
    expect(fs.statSync(written.case.fixture).mode & 0o777).toBe(0o640);
    expect(fs.statSync(path.join(generation, 'entry.json')).mode & 0o777).toBe(0o640);
    expect(fs.statSync(path.join(keyRoot, 'current')).mode & 0o777).toBe(0o640);
  });

  it.each([
    ['task', value => ({ ...value, task_id: '330ba393-1947-434b-9d8d-06b2d55630d1' })],
    ['criterion', value => ({ ...value, criterion: '未知冻结标准' })],
    ['head', value => ({ ...value, candidate_revision: '8'.repeat(40) })],
  ])('错 %s 不读回登记', (_label, mutate) => {
    const { registry, request } = setup();
    registry.register(request);
    const key = { repo: request.repo, task_id: taskId, criterion,
      candidate_revision: candidateRevision };
    expect(() => registry.read(mutate(key))).toThrow('poteto_qa_case_unknown');
  });

  it('fixture 变化后拒绝读回，同键不同内容拒绝覆盖', () => {
    const { fixture, registry, request } = setup();
    const written = registry.register(request);
    fs.writeFileSync(fixture, 'printf changed\\n');
    expect(() => registry.register(request)).toThrow('poteto_qa_case_conflict');
    fs.writeFileSync(written.case.fixture, 'printf tampered\\n');
    expect(() => registry.read({ repo: request.repo, task_id: taskId, criterion,
      candidate_revision: candidateRevision })).toThrow('poteto_qa_case_fixture_changed');
  });

  it('未知字段和调用者提供的摘要均拒绝', () => {
    const { registry, request } = setup();
    expect(() => registry.register({ ...request, fixture_sha256: '0'.repeat(64) }))
      .toThrow('poteto_qa_case_request_invalid');
    expect(() => registry.read({ repo: request.repo, task_id: taskId, criterion,
      candidate_revision: candidateRevision, case_id: request.case_id }))
      .toThrow('poteto_qa_case_request_invalid');
  });

  it('指针在读取中变化时重试并只返回完整 generation', () => {
    const { registry, request } = setup();
    const first = registry.register(request);
    let reads = 0;
    const retrying = createPotetoQaCaseRegistry({ root: registry.root, getuid: process.getuid,
      ownerUid: process.getuid(),
      protectParents: false,
      onReadGeneration: () => {
        reads += 1;
        if (reads === 1) fs.writeFileSync(path.join(registry.root, first.key, 'current'), `${first.generation}\n\n`);
      } });
    expect(retrying.read({ repo: request.repo, task_id: taskId, criterion,
      candidate_revision: candidateRevision })).toEqual(first);
    expect(reads).toBeGreaterThan(1);
  });

  it('只把同一 release 的 launcher、probe、manifest 和管理命令原子切换为 active', () => {
    const { root } = setup(process.getuid, os.homedir());
    const release = path.join(root, 'release-v1');
    fs.mkdirSync(release, { mode: 0o700 });
    for (const file of ['run-poteto-qa', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs', 'poteto-qa-cases.json']) {
      fs.writeFileSync(path.join(release, file), `${file}\n`, { mode: file === 'run-poteto-qa' ? 0o700 : 0o600 });
    }
    const profile = path.join(root, 'active.json');
    const active = activatePotetoQaRelease({ release, profile, ownerUid: process.getuid(),
      readerGid: process.getgid(), getuid: process.getuid });
    expect(JSON.parse(fs.readFileSync(profile, 'utf8'))).toEqual(active);
    expect(active).toMatchObject({ release: fs.realpathSync(release),
      launcher: path.join(fs.realpathSync(release), 'run-poteto-qa'),
      sha256: sha256(fs.readFileSync(path.join(release, 'run-poteto-qa'))),
      artifacts: { 'poteto-qa-probe.mjs': sha256(fs.readFileSync(path.join(release, 'poteto-qa-probe.mjs'))) } });
    const loaded = loadCodingLauncher(profile, { requireRelease: true, ownerUid: process.getuid() });
    expect(loaded).toMatchObject({ launcher: active.launcher, launcherSha256: active.sha256,
      releaseArtifacts: expect.any(Array) });
    expect(fs.statSync(release).mode & 0o777).toBe(0o750);
    expect(fs.statSync(profile).mode & 0o777).toBe(0o640);
    expect(fs.statSync(path.join(release, 'run-poteto-qa')).mode & 0o777).toBe(0o750);
    expect(fs.statSync(path.join(release, 'poteto-qa-probe.mjs')).mode & 0o777).toBe(0o640);
    for (const file of ['run-poteto-qa', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs', 'poteto-qa-cases.json']) {
      const target = path.join(release, file);
      const original = fs.readFileSync(target);
      fs.appendFileSync(target, 'tampered');
      expect(() => verifiedLauncher(loaded.launcher, loaded.launcherSha256, loaded.launcherUid,
        loaded.releaseArtifacts), file).toThrow('coding_launcher_unverified');
      fs.writeFileSync(target, original, { mode: file === 'run-poteto-qa' ? 0o700 : 0o600 });
    }
    fs.unlinkSync(path.join(release, 'poteto-qa-probe.mjs'));
    expect(() => activatePotetoQaRelease({ release, profile, ownerUid: process.getuid(), readerGid: process.getgid(),
      getuid: process.getuid })).toThrow('poteto_qa_case_release_invalid');
    expect(JSON.parse(fs.readFileSync(profile, 'utf8'))).toEqual(active);
    expect(() => loadCodingLauncher(profile, { requireRelease: true, ownerUid: process.getuid() }))
      .toThrow('coding_launcher_config_invalid');
    expect(() => verifiedLauncher(loaded.launcher, loaded.launcherSha256, loaded.launcherUid,
      loaded.releaseArtifacts)).toThrow('coding_launcher_unverified');
  });

  it('同键并发首次登记只有一个写入者成功', async () => {
    const { registry, request, root } = setup();
    const start = path.join(root, 'start');
    const module = new URL('./poteto-qa-cases.mjs', import.meta.url).pathname;
    const run = content => new Promise(resolve => {
      const fixture = path.join(root, `${content}.sh`);
      fs.writeFileSync(fixture, content, { mode: 0o600 });
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs'; import { createPotetoQaCaseRegistry } from ${JSON.stringify(module)};
        while (!fs.existsSync(process.env.START)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);
        // 给共享 CI 的磁盘同步留出两秒，验证登记冲突的语义。
        try { createPotetoQaCaseRegistry({root:process.env.ROOT,ownerUid:process.getuid(),readerGid:process.getgid(),protectParents:false,writeRetries:400}).register(JSON.parse(process.env.REQUEST)); console.log('written'); }
        catch (error) { console.log(error.message); }
      `], { env: { ...process.env, START: start, ROOT: registry.root,
        REQUEST: JSON.stringify({ ...request, fixture, case_id: `case-${content}` }) } });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.on('close', () => resolve(output.trim()));
    });
    const first = run('first');
    const second = run('second');
    fs.writeFileSync(start, 'go');
    expect((await Promise.all([first, second])).sort()).toEqual(['poteto_qa_case_conflict', 'written']);
    expect(registry.read({ repo: request.repo, task_id: taskId, criterion, candidate_revision: candidateRevision })
      .case.id).toMatch(/^case-(first|second)$/);
  });
});

it('独立登记端按受保护仓身份写入并读回四元组，撤销仓身份后停止提供用例', () => {
  const { request, root } = setup();
  const repo = 'perfectuser21/zenithjoy-skills';
  const enrolled = new Map([[repo, { repo }]]);
  const registry = createPotetoQaCaseRegistry({ root: path.join(root, 'registrations'),
    ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false,
    lookupRegisteredRepo: name => enrolled.get(name) });
  const key = { repo, task_id: request.task_id, criterion: request.criterion, candidate_revision: request.candidate_revision };
  const entry = registry.register({ ...request, repo });
  expect(registry.read(key)).toEqual(entry);
  expect(() => registry.register({ ...request, repo: 'other/skills' })).toThrow('request_invalid');
  enrolled.clear();
  expect(() => registry.read(key)).toThrow('request_invalid');
});

it('复核后的隔离 PostgreSQL 提案从回放到实际登记读回相同环境和 pin',async()=>{
  const {proposedCase}=await import('./poteto-qa-registrar.mjs');
  const {registrationRequest}=await import('./poteto-qa-registrar-service.mjs');
  const {registry,fixture,request}=setup();
  const binding={repo:request.repo,task_id:taskId,head:candidateRevision,criteria:['隔离 PostgreSQL 迁移']};
  const assertion={kind:'node_behavior',source:"require('node:assert').equal(process.env.PGDATABASE,'cecelia_scratch')"};
  const proposal={criterion:binding.criteria[0],assertion:{...assertion,profile:'postgres-1g'}};
  const entry=proposedCase(binding,proposal);
  expect(entry.case.runtime).toEqual({profile:'postgres-1g',image:expect.stringMatching(/^sha256:[0-9a-f]{64}$/)});
  fs.writeFileSync(fixture,entry.case.fixtureBytes);
  const saved=registry.register(registrationRequest(entry,fixture));
  expect(saved.registration).toEqual(entry.registration);
  const key={repo:binding.repo,task_id:taskId,criterion:proposal.criterion,candidate_revision:binding.head};
  const actual=registry.read(key);
  expect(actual.case.runtime).toEqual(entry.case.runtime);
  expect(actual.case.argv).toEqual(entry.case.argv);
  expect(casePin(actual.case)).toEqual(entry.registration.case_pin.value);
  const ordinary=proposedCase(binding,{...proposal,assertion});
  expect(ordinary.case).not.toHaveProperty('runtime');
  expect(ordinary.registration.case_pin).not.toEqual(entry.registration.case_pin);
  expect(registrationRequest(ordinary,fixture)).not.toHaveProperty('runtime');
  for(const invalid of [{profile:'custom'},{profile:'postgres-1g',image:'sha256:'+'a'.repeat(64)},{runtime:{}}]) {
    expect(()=>proposedCase(binding,{...proposal,assertion:{...assertion,...invalid}})).toThrow();
  }
  expect(()=>proposedCase({...binding,repo:'perfectuser21/zenithjoy-workspace'},proposal)).toThrow();
  expect(()=>proposedCase({...binding,criteria:['文件内容正确']},{...proposal,criterion:'文件内容正确'})).toThrow();
});
