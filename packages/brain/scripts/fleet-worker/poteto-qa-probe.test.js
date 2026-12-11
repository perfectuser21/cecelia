import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createPotetoQaCaseRegistry } from './poteto-qa-cases.mjs';
import { createPotetoQaProbe } from './poteto-qa-probe.mjs';
import { proposedCase } from './poteto-qa-registrar.mjs';
import { replayReviewedCases } from './poteto-qa-registrar-replay.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const caseDigest = item => sha256(JSON.stringify([item.id, item.argv, item.fixture_sha256]));
const TASK_ID = '95d9431c-94c5-45f1-a5c7-18a231b24b0f';
const request = criteria => ({
  repo: 'perfectuser21/cecelia', revision: 'a'.repeat(40), candidate_revision: 'a'.repeat(40),
  qa_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f',
  task_id: TASK_ID, stdin_sha256: sha256('{"fixed":true}'), stdin: '{"fixed":true}', criteria,
});
const mapped = criterion => [{ criterion }];

function fixture(repo = 'perfectuser21/cecelia') {
  const calls = [];
  const command = vi.fn(async (bin, args, options = {}) => {
    calls.push([bin, args, options]);
    if (bin === '/usr/bin/git' && args[2] === 'remote') return { code: 0,
      stdout: Buffer.from(`https://github.com/${repo}.git\n`) };
    if (bin === '/usr/bin/git' && args[2] === 'fetch') return { code: 0, stdout: Buffer.alloc(0) };
    if (args[0] === 'image' && args[1] === 'inspect') return { code: 0, stdout: Buffer.from('{}') };
    if (args[0] === 'create') return { code: 0, stdout: Buffer.from('container-id\n') };
    if (args[0] === 'inspect') return { code: 0,
      stdout: Buffer.from('{"Status":"exited","ExitCode":0}\n') };
    if (args[0] === 'rm') return { code: 0, stdout: Buffer.alloc(0) };
    throw new Error('unexpected command');
  });
  const streamArchive = vi.fn(async options => {
    calls.push(['streamArchive', options]);
    return { sourceCode: 0, code: 0, stdout: Buffer.from('ok\n'), stderr: Buffer.alloc(0) };
  });
  const criterion = '蓝绿公钥经环境文件逐字节传入 green';
  const testCase = { id: 'bluegreen-public-key', criterion, argv: ['bash', '/poteto-qa-case'],
    fixture: '/usr/local/libexec/cecelia/poteto-qa-fixtures/bluegreen-public-key.test.sh',
    fixture_sha256: sha256('fixture') };
  const manifest = {
    schema_version: 'poteto-qa-cases/v3', repo: 'perfectuser21/cecelia',
    repository: '/var/lib/cecelia/repository/cecelia.git',
    image: `sha256:${'c'.repeat(64)}`,
    cases: [testCase],
    registrations: [{ repo: 'perfectuser21/cecelia', task_id: TASK_ID, criterion,
      candidate_revision: 'a'.repeat(40), case_id: 'bluegreen-public-key',
      case_pin: { kind: 'sha256', value: caseDigest(testCase) } }],
  };
  return { calls, command, streamArchive, criterion, manifest };
}

describe('Poteto 受保护隔离证据探针', () => {
  it('独立登记对 Cecelia 使用完整受保护清单，并分别复跑基线和候选', async () => {
    const f = fixture();
    const base = 'b'.repeat(40), head = 'd'.repeat(40);
    const proposal = { criterion: '当前候选实际暴露受审验收行为',
      assertion: { kind: 'node_behavior', source: 'console.log("qa-fixture");' } };
    let exitCode = 0;
    const command = async (bin, args, options) => args[0] === 'inspect'
      ? { code: 0, stdout: Buffer.from(JSON.stringify({ Status: 'exited', ExitCode: exitCode })) }
      : f.command(bin, args, options);
    const streamArchive = vi.fn(async ({ sourceArgs }) => {
      exitCode = sourceArgs.at(-1) === base ? 1 : 0;
      return { sourceCode: 0, code: exitCode, stdout: Buffer.from('qa-fixture\n'), stderr: Buffer.alloc(0) };
    });
    const readManifest = vi.fn(() => f.manifest);
    const result = await replayReviewedCases({ task_id: TASK_ID, repo: f.manifest.repo,
      base, head, proposals: [proposal], author_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f' }, {
      readManifest, probeFactory: options => createPotetoQaProbe({ ...options, command, streamArchive }),
    });
    expect(readManifest).toHaveBeenCalledWith(f.manifest.repo);
    expect(streamArchive.mock.calls.map(([{ sourceArgs }]) => sourceArgs.at(-1))).toEqual([base, head]);
    expect(result).toEqual([{ criterion: proposal.criterion, fixture_sha256: sha256(proposal.assertion.source),
      base_revision: base, head_revision: head, base_exit: 1, head_exit: 0 }]);
  });

  it('Brain scoped 重放基线和候选都只使用固定依赖镜像', async () => {
    const f = fixture();
    const base = 'b'.repeat(40), head = 'd'.repeat(40), image = 'sha256:' + 'e'.repeat(64);
    const proposal = { criterion: 'Brain 行为从准确快照读取', assertion: { kind: 'node_behavior',
      source: 'require("express"); require("./packages/brain/package.json");' } };
    let exitCode = 0;
    const command = async (bin, args, options) => args[0] === 'inspect'
      ? { code: 0, stdout: Buffer.from(JSON.stringify({ Status: 'exited', ExitCode: exitCode })) }
      : f.command(bin, args, options);
    const streamArchive = vi.fn(async ({ sourceArgs }) => {
      exitCode = sourceArgs.at(-1) === base ? 1 : 0;
      return { sourceCode: 0, code: exitCode, stdout: Buffer.alloc(0),
        stderr: Buffer.from('Error: Cannot find module "IGNORE_ON_BUSINESS_EXIT"') };
    });
    const binding = { task_id: TASK_ID, repo: f.manifest.repo, base, head, proposals: [proposal],
      author_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f' };
    const expected = proposedCase(binding, proposal, image);
    await expect(replayReviewedCases(binding, { brainImage: image, readManifest: () => f.manifest,
      probeFactory: options => createPotetoQaProbe({ ...options, command, streamArchive }) }))
      .resolves.toMatchObject([{ base_exit: 1, head_exit: 0, case_pin: expected.registration.case_pin.value }]);
    const replays = f.calls.filter(([, args]) => args[0] === 'create');
    expect(replays).toHaveLength(2);
    for (const [, args] of replays) {
      expect(args).toEqual(expect.arrayContaining([image, '--network=none', '--read-only', '--pull=never']));
      expect(args).not.toContain(f.manifest.image);
      expect(args.slice(-2)).toEqual(['/usr/local/bin/node', '/workspace/.poteto-qa-case.cjs']);
      expect(args.some(arg => arg.startsWith('--mount') || arg.startsWith('--volume'))).toBe(false);
    }
    expect(streamArchive.mock.calls.map(([{ sourceArgs }]) => sourceArgs.at(-1))).toEqual([base, head]);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-brain-runtime-'));
    try {
      const fixtureFile = path.join(directory, 'approved.cjs');
      fs.writeFileSync(fixtureFile, expected.case.fixtureBytes, { mode: 0o600 });
      const registry = createPotetoQaCaseRegistry({ root: path.join(directory, 'registry'),
        ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false });
      const { case_pin: casePin, ...entry } = expected.registration;
      expect(registry.register({ ...entry, fixture: fixtureFile, argv: expected.case.argv, runtime: expected.case.runtime })
        .registration.case_pin).toEqual(casePin);
      const probe = createPotetoQaProbe({ manifest: f.manifest, command, streamArchive, loadRegistration: registry.read });
      const input = { ...request(mapped(proposal.criterion)), candidate_revision: head, revision: head };
      const qa = await probe(input);
      expect(qa.observations[0]).toMatchObject({ case_pin: casePin, passed: true });
      expect(JSON.parse(qa.observations[0].bytes).runtime).toMatchObject({ image, base });
      expect(f.calls.filter(([, args]) => args[0] === 'create').at(-1)[1]).toContain(image);
      await expect(probe({ ...input, revision: 'f'.repeat(40) })).rejects.toThrow('registration_mismatch');
      await expect(probe({ ...input, candidate_revision: 'f'.repeat(40) })).rejects.toThrow('coverage_missing');
      const invalidImage = async (bin, args, options) => args[0] === 'image'
        ? { code: 0, stdout: Buffer.from('{"Volumes":{"/workspace":{}}}') }
        : command(bin, args, options);
      await expect(createPotetoQaProbe({ manifest: f.manifest, command: invalidImage,
        streamArchive, loadRegistration: registry.read })(input)).rejects.toThrow('container_create_failed');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [125, 'Error: Cannot find module "/PRIVATE_PATH/TOKEN"', 'fixture_module_missing'],
    [125, 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package "PRIVATE_TOKEN"', 'fixture_module_missing'],
    [125, 'Error: ENOENT: no such file or directory, open "/PRIVATE_PATH/TOKEN"', 'fixture_enoent'],
    [125, 'Error: spawn /PRIVATE_PATH/TOKEN ENOENT', 'fixture_enoent'],
    [125, 'const TOKEN = "PRIVATE_TOKEN";\nSyntaxError: Unexpected token', 'fixture_syntax_error'],
    [125, 'AssertionError [ERR_ASSERTION]: PRIVATE_TOKEN', 'fixture_assertion_failed'],
    [125, 'Error: timed out waiting for brain-test-ready: PRIVATE_TOKEN', 'fixture_startup_timeout'],
    [125, 'Error: Brain did not report native readiness', 'fixture_other'],
    [125, '{"message":"SyntaxError: PRIVATE_TOKEN","reason":"sandbox_dependency_image_invalid"}', 'fixture_other'],
    [125, 'x'.repeat(64 * 1024) + '\nError: Cannot find module "PRIVATE_TOKEN"', 'fixture_other'],
    [201, 'AssertionError [ERR_ASSERTION]: PRIVATE_TOKEN', 'sandbox_dependency_image_invalid'],
  ])('Brain 重放将退出 %s 与 stderr 映射为有界执行故障', async (exitCode, stderr, reason) => {
    const f = fixture();
    const base = 'b'.repeat(40), head = 'd'.repeat(40);
    const binding = { task_id: TASK_ID, repo: f.manifest.repo, base, head,
      author_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f', proposals: [{
        criterion: 'Brain scoped 环境诊断',
        assertion: { kind: 'node_behavior', source: 'process.exit(125)' },
      }] };
    const command = async (bin, args, options) => args[0] === 'inspect'
      ? { code: 0, stdout: Buffer.from(JSON.stringify({ Status: 'exited', ExitCode: exitCode })) }
      : f.command(bin, args, options);
    const streamArchive = vi.fn(async () => ({ sourceCode: 0, code: exitCode,
      stdout: Buffer.from('SyntaxError: PRIVATE_STDOUT_TOKEN'), stderr: Buffer.from(stderr) }));
    const error = await replayReviewedCases(binding, { brainImage: 'sha256:' + 'e'.repeat(64), readManifest: () => f.manifest,
      probeFactory: options => createPotetoQaProbe({ ...options, command, streamArchive }) }).catch(error => error);
    expect(error).toMatchObject({ message: 'qa_registrar_replay_unavailable',
      diagnostic: { revision: 'base', criterion_index: 0, reason } });
    expect(JSON.stringify(error)).not.toMatch(/PRIVATE_|SECRET_|TOKEN/);
    expect(streamArchive.mock.calls.map(([args]) => args.sourceArgs.at(-1))).toEqual([base]);
  });

  it('新任务的冻结标题通过固定模板执行，无需查询人工登记', async () => {
    const f = fixture();
    const criterion = '独立验收：README.md 新增可见标题「部署验证」';
    const loadRegistration = vi.fn(() => { throw Error('poteto_qa_case_unknown'); });
    f.streamArchive.mockResolvedValueOnce({ sourceCode: 0, code: 0,
      stdout: Buffer.from('poteto-markdown-heading:present\n'), stderr: Buffer.alloc(0) });
    const report = await createPotetoQaProbe({ manifest: f.manifest, command: f.command,
      streamArchive: f.streamArchive, loadRegistration })(request(mapped(criterion)));
    expect(report.observations[0]).toMatchObject({ criterion, passed: true,
      case_id: 'protected-markdown-heading-added-v1', recipe: { mode: 'red-green', exit_code: 0 } });
    expect(loadRegistration).not.toHaveBeenCalled();
  });

  it('从 Workspace 自己的 Git 缓存和四元组登记产出验收证据', async () => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const { command, streamArchive, criterion, manifest: old } = fixture(repo);
    const input = { ...request(mapped(criterion)), repo };
    const manifest = { ...old, repo, repository: '/var/lib/cecelia/repository/workspace.git', cases: [], registrations: [] };
    const testCase = old.cases[0];
    const registration = { ...old.registrations[0], repo };
    const loadRegistration = vi.fn(() => ({ case: testCase, registration }));
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, loadRegistration,
      readFile: () => Buffer.from('fixture') });
    expect((await probe(input)).observations[0]).toMatchObject({ criterion, passed: true });
    expect(loadRegistration).toHaveBeenCalledWith({ repo, task_id: input.task_id, criterion,
      candidate_revision: input.candidate_revision });
    expect(streamArchive).toHaveBeenCalledWith(expect.objectContaining({
      sourceArgs: ['-C', manifest.repository, 'archive', '--format=tar', input.revision],
    }));
    expect(command).toHaveBeenCalledWith('/usr/bin/git',
      ['-C', manifest.repository, 'fetch', '--no-tags', '--force', `https://github.com/${repo}.git`, input.revision],
      expect.anything());
    loadRegistration.mockReturnValueOnce(undefined);
    await expect(probe(input)).rejects.toThrow('poteto_qa_probe_coverage_missing');
    loadRegistration.mockReturnValueOnce({ case: testCase, registration: old.registrations[0] });
    await expect(probe(input)).rejects.toThrow('poteto_qa_probe_registration_mismatch');
    await expect(probe({ ...input, repo: old.repo })).rejects.toThrow('poteto_qa_probe_request_invalid');
    const legacy = { ...old, repo, schema_version: 'poteto-qa-cases/v1' };
    expect(() => createPotetoQaProbe({ manifest: legacy })).toThrow('poteto_qa_probe_manifest_invalid');
    expect(() => createPotetoQaProbe({ manifest: { ...manifest, cases: old.cases } }))
      .toThrow('poteto_qa_probe_manifest_invalid');
  });

  it.each([
    ['Workspace 开发入口说明记录已登记候选的 L3 后独立验收与原任务回执查询，且引用现有自动触发流程。', 'red-green'],
    ['Workspace 开发入口继续保留已登记候选的 L3 后独立验收说明和原任务回执查询。', 'keep-green'],
  ])('从固定 Workspace 用例自动选择 %s 并实跑固定断言', async (criterion, mode) => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const { calls, command, streamArchive, manifest: old } = fixture(repo);
    const manifest = { ...old, repo, cases: [], registrations: [] };
    const input = { ...request(mapped(criterion)), repo };
    const loadRegistration = vi.fn(() => undefined);
    streamArchive.mockResolvedValueOnce({ sourceCode: 0, code: 0, stdout: Buffer.from('poteto-workspace-handoff:satisfied\n') });
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, loadRegistration,
      readFile: () => { throw Error('固定用例不能读取候选提供的路径'); } });
    const result = await probe(input);
    expect(loadRegistration).not.toHaveBeenCalled();
    const observation = result.observations[0];
    expect(observation).toMatchObject({ criterion, case_id: `workspace-protected-handoff-${mode}`,
      recipe: { mode, image: manifest.image, exit_code: 0 }, observation: 'exit=0' });
    const create = calls.find(([, args]) => args[0] === 'create')[1];
    expect(create.slice(-2)).toEqual(['node', '/tmp/poteto-qa-case']);
    expect(create).toContain(manifest.image);
    const encoded = create.find(value => value.startsWith('--env=POTETO_QA_FIXTURE=')).split('=')[2];
    const working = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-protected-case-'));
    try {
      const fixtureFile = path.join(working, 'protected.cjs');
      const instructions = path.join(working, 'AGENTS.md');
      fs.writeFileSync(fixtureFile, Buffer.from(encoded, 'base64'));
      const runFixture = () => spawnSync(process.execPath, [fixtureFile], { cwd: working }).status;
      fs.writeFileSync(instructions, '# 产品\n\n尚未发布验收说明。\n');
      expect(runFixture()).toBe(1);
      fs.writeFileSync(instructions, '# 产品\n\n## P-Stack 候选交付\n\nL3 Code Gate 后按当前 PR 的完整提交 SHA 运行[签名验收试点](.github/workflows/workspace-poteto-qa-pilot.yml)。原任务读回独立签名回执 poteto/independent-e2e-v1。\n');
      expect(runFixture()).toBe(0);
      // Workspace #2673 的 AGENTS.md Git blob a240a9c87e11e6357f8dcf615ad730b1fe40f85b。
      const current = fs.readFileSync(new URL('./fixtures/workspace-qa-handoff-99312d3.txt', import.meta.url), 'utf8');
      fs.writeFileSync(instructions, current);
      expect(runFixture()).toBe(0);
      fs.writeFileSync(instructions, current.replace('当前提交 SHA', '当前 PR 的完整提交 SHA'));
      expect(runFixture()).toBe(0);
      fs.writeFileSync(instructions, current.replace('当前提交 SHA', '当前 40 位提交 SHA'));
      expect(runFixture()).toBe(0);
      fs.writeFileSync(instructions, current.replace('workspace-poteto-qa-pilot.yml', 'workspace-poteto-other.yml'));
      expect(runFixture()).toBe(1);
      fs.writeFileSync(instructions, current.replace('当前提交 SHA', '当前提交的 7 位短 SHA'));
      expect(runFixture()).toBe(1);
      fs.writeFileSync(instructions, current.replace('核对当前 PR 的基线和提交', '查看 PR 列表'));
      expect(runFixture()).toBe(1);
      fs.unlinkSync(instructions);
      fs.symlinkSync(fixtureFile, instructions);
      expect(runFixture()).toBe(125);
    } finally {
      fs.rmSync(working, { recursive: true, force: true });
    }
  });

  it.each([
    ['贡献指南的本地开发准备段能直接进入 Toonflow 现有中央开发技能步骤。', 'red-green'],
    ['Toonflow 贡献指南的本地开发准备段继续保留中央开发技能直达入口。', 'keep-green'],
  ])('自动复用 Toonflow 受保护的贡献指南用例 %s', async (criterion, mode) => {
    const repo = 'perfectuser21/zenithjoy-toonflow';
    const { command, streamArchive, manifest: old } = fixture(repo);
    const manifest = { ...old, repo, cases: [], registrations: [] };
    const loadRegistration = vi.fn(() => undefined);
    const working = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-toonflow-contributing-'));
    try {
      const scriptDirectory = path.join(working, 'scripts');
      const setupScript = path.join(scriptDirectory, 'ensureCodingSkillsSource.sh');
      const instructions = path.join(working, 'AGENTS.md');
      const guide = path.join(working, 'CONTRIBUTING.md');
      const fixtureFile = path.join(working, 'external.cjs');
      fs.mkdirSync(scriptDirectory);
      fs.writeFileSync(setupScript, '#!/bin/sh\nexit 42\n', { mode: 0o755 });
      const skills = '# 仓库\n\n## 中央开发技能\n\n运行 `bash scripts/ensureCodingSkillsSource.sh` 后读取 `.claude/skills/dev/SKILL.md`。\n';
      const ready = '# 贡献\n\n## 准备开发环境\n\n- 按 [中央开发技能](./AGENTS.md#中央开发技能) 准备。\n';
      fs.writeFileSync(instructions, skills);
      let result;
      const create = command.getMockImplementation();
      command.mockImplementation(async (bin, args, options) => {
        if (args[0] === 'create') {
          const key = '--env=POTETO_QA_FIXTURE=';
          const encoded = args.find(value => value.startsWith(key)).slice(key.length);
          fs.writeFileSync(fixtureFile, Buffer.from(encoded, 'base64'));
        }
        if (args[0] === 'inspect') {
          return { code: 0, stdout: Buffer.from(JSON.stringify({ Status: 'exited', ExitCode: result.status })) };
        }
        return create(bin, args, options);
      });
      streamArchive.mockImplementation(async () => {
        result = spawnSync(process.execPath, [fixtureFile], { cwd: working });
        return { sourceCode: 0, code: result.status, stdout: result.stdout, stderr: result.stderr };
      });
      const probe = createPotetoQaProbe({ manifest, command, streamArchive, loadRegistration });
      const input = { ...request(mapped(criterion)), repo, candidate_revision: 'b'.repeat(40) };
      fs.writeFileSync(guide, ready.replace('](./AGENTS.md#中央开发技能)', '](./AGENTS.md#其他)'));
      expect((await probe(input)).observations[0]).toMatchObject({ criterion, passed: false,
        recipe: { mode, exit_code: 1 } });
      fs.writeFileSync(guide, ready);
      expect((await probe({ ...input, revision: input.candidate_revision })).observations[0]).toMatchObject({
        criterion, passed: true, recipe: { mode, exit_code: 0 } });
      fs.writeFileSync(guide, ready.replace('- 按 ', '\x60\x60\x60md\n- 按 ') + '\x60\x60\x60\n');
      expect((await probe(input)).observations[0].passed).toBe(false);
      fs.writeFileSync(guide, ready.replace('[中央开发技能]', '\x60[中央开发技能]').replace(') 准备', ')\x60 准备'));
      expect((await probe(input)).observations[0].passed).toBe(false);
      fs.writeFileSync(guide, ready.replace('- 按 ', '<!-- - 按 ').replace('准备。', '准备。 -->'));
      expect((await probe(input)).observations[0].passed).toBe(false);
      fs.writeFileSync(guide, ready);
      fs.writeFileSync(instructions, skills.replace('## 中央开发技能', '## 其他'));
      expect((await probe(input)).observations[0].passed).toBe(false);
      fs.writeFileSync(instructions, skills);
      fs.chmodSync(setupScript, 0o644);
      expect((await probe(input)).observations[0].passed).toBe(false);
      fs.unlinkSync(guide);
      fs.symlinkSync(instructions, guide);
      await expect(probe(input)).rejects.toThrow('poteto_qa_probe_exit_unconfirmed');
      expect(loadRegistration).not.toHaveBeenCalled();
      await expect(probe({ ...input, criteria: mapped(criterion + '其他要求') }))
        .rejects.toThrow('poteto_qa_probe_coverage_missing');
    } finally {
      fs.rmSync(working, { recursive: true, force: true });
    }
  });

  it('Node 以 1 异常退出且无受信断言观察时不能算红', async () => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const { command, streamArchive, manifest: old } = fixture(repo);
    const probe = createPotetoQaProbe({ manifest: { ...old, repo, cases: [], registrations: [] }, command, streamArchive });
    const criterion = 'Workspace 开发入口说明记录已登记候选的 L3 后独立验收与原任务回执查询，且引用现有自动触发流程。';
    const input = { ...request(mapped(criterion)), repo, revision: 'b'.repeat(40) };
    const original = command.getMockImplementation();
    command.mockImplementation((bin, args, options) => args[0] === 'inspect'
      ? { code: 0, stdout: Buffer.from('{"Status":"exited","ExitCode":1}') }
      : original(bin, args, options));
    streamArchive.mockResolvedValueOnce({ sourceCode: 0, code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('Node 加载失败') });
    await expect(probe(input)).rejects.toThrow('poteto_qa_probe_recipe_observation_unconfirmed');
    streamArchive.mockResolvedValueOnce({ sourceCode: 0, code: 1, stdout: Buffer.from('poteto-workspace-handoff:unsatisfied\n') });
    expect((await probe(input)).observations[0]).toMatchObject({ passed: false, observation: 'exit=1' });
  });

  it('缺少可信用例或候选试图附带命令、路径、模式时在读 Git 之前拒绝', async () => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const { command, manifest: old } = fixture(repo);
    const probe = createPotetoQaProbe({ manifest: { ...old, repo, cases: [], registrations: [] }, command });
    const input = { ...request(mapped('未经批准的新条款')), repo };
    await expect(probe(input)).rejects.toThrow('poteto_qa_probe_coverage_missing');
    for (const field of ['argv', 'fixture', 'mode']) {
      await expect(probe({ ...input, criteria: [{ criterion: '未经批准的新条款', [field]: '不受信任' }] }))
        .rejects.toThrow('poteto_qa_probe_criteria_untrusted');
    }
    expect(command).not.toHaveBeenCalled();
  });

  it('生产清单显式使用 Worker 独立源缓存，不复用旧源码镜像', () => {
    const production = JSON.parse(fs.readFileSync(
      new URL('./fixtures/poteto-qa-cases.json', import.meta.url), 'utf8'));
    expect(production.repository).toBe('/usr/local/var/cecelia/poteto-qa-source/cecelia');
    expect(production.repository).not.toBe('/var/lib/cecelia/repository/cecelia');
  });
  it('从固定用例运行同一 revision，返回真实退出、观察、摘要和请求绑定', async () => {
    const { calls, command, streamArchive, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, streamArchive,
      readFile: () => Buffer.from('fixture') });
    const result = await probe(request([{ criterion }]));

    expect(result).toMatchObject({
      repo: 'perfectuser21/cecelia', task_id: TASK_ID, revision: 'a'.repeat(40),
      candidate_revision: 'a'.repeat(40),
      qa_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f', stdin_sha256: sha256('{"fixed":true}'),
      observations: [{ criterion, passed: true, observation: 'exit=0' }],
    });
    expect(result.observations[0].bytes).toEqual(expect.any(Buffer));
    const create = calls.find(([, args]) => args[0] === 'create')[1];
    for (const flag of ['--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=65534:65534', '--pull=never', '--interactive']) expect(create).toContain(flag);
    expect(create.some(value => value.startsWith('--mount'))).toBe(false);
    expect(create.some(value => /TOKEN|KEY|DOCKER_HOST/.test(value))).toBe(false);
    expect(create).toContain('--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700');
    expect(create).toContain('--entrypoint=/bin/sh');
    expect(create).toContain('/tmp/poteto-qa-case');
    expect(calls.some(([, args]) => args?.[0] === 'cp')).toBe(false);
    expect(command).toHaveBeenCalledWith('/opt/homebrew/bin/docker',
      ['inspect', '--format={{json .State}}', expect.stringMatching(/^poteto-qa-/)]);
    expect(command).toHaveBeenCalledWith('/usr/bin/git',
      ['-C', manifest.repository, 'remote', 'get-url', 'origin'], expect.objectContaining({
        env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0' }),
      }));
    expect(command).toHaveBeenCalledWith('/usr/bin/git',
      ['-C', manifest.repository, 'fetch', '--no-tags', '--force',
        'https://github.com/perfectuser21/cecelia.git', request([]).revision], expect.objectContaining({
        env: expect.not.objectContaining({ GH_TOKEN: expect.anything(), GITHUB_TOKEN: expect.anything() }),
      }));
    expect(streamArchive).toHaveBeenCalledWith(expect.objectContaining({
      sourceBin: '/usr/bin/git',
      sourceArgs: ['-C', manifest.repository, 'archive', '--format=tar', request([]).revision],
      targetBin: '/opt/homebrew/bin/docker',
      targetArgs: ['start', '--attach', '--interactive', expect.stringMatching(/^poteto-qa-/)],
    }));
  });

  it('同次验收中仅明确登记的 PostgreSQL 用例使用 1 GiB 并记录选定镜像', async () => {
    const { calls, command, streamArchive, criterion, manifest } = fixture();
    const pgCriterion = 'Canvas uses isolated PostgreSQL';
    const runtime = { profile: 'postgres-1g', image: 'sha256:' + 'd'.repeat(64) };
    const pg = { ...manifest.cases[0], id: 'canvas-postgres', criterion: pgCriterion, runtime };
    const pgPin = sha256(JSON.stringify([pg.id, pg.argv, pg.fixture_sha256, [runtime.profile, runtime.image]]));
    const probe = createPotetoQaProbe({ manifest, command, streamArchive,
      readFile: () => Buffer.from('fixture'),
      loadRegistration: key => key.criterion === pgCriterion ? {
        case: pg, registration: { case_pin: { kind: 'sha256', value: pgPin } },
      } : undefined,
    });

    const result = await probe(request([{ criterion }, { criterion: pgCriterion }]));
    const [legacy, postgres] = calls.filter(([, args]) => args?.[0] === 'create').map(([, args]) => args);
    expect(legacy).toEqual(expect.arrayContaining([manifest.image, '--memory=512m', '--memory-swap=512m']));
    expect(postgres).toEqual(expect.arrayContaining([runtime.image, '--memory=1g', '--memory-swap=1g',
      '--network=none', '--read-only', '--user=65534:65534', '--pull=never']));
    expect(JSON.parse(result.observations[0].bytes).runtime).toBeUndefined();
    expect(result.observations[1].case_pin.value).toBe(pgPin);
    expect(JSON.parse(result.observations[1].bytes).runtime).toEqual({ ...runtime, memory: '1g' });
  });

  it('隔离 PostgreSQL 内存耗尽不能作为业务红测证据', async () => {
    const { command, streamArchive, criterion, manifest } = fixture();
    const original = command.getMockImplementation();
    command.mockImplementation((bin, args, options) => args[0] === 'inspect'
      ? { code: 0, stdout: Buffer.from('{"Status":"exited","ExitCode":137,"OOMKilled":true}') }
      : original(bin, args, options));
    streamArchive.mockResolvedValue({ sourceCode: 0, code: 137 });
    const runtime = { profile: 'postgres-1g', image: 'sha256:' + 'd'.repeat(64) };
    const pg = { ...manifest.cases[0], id: 'canvas-postgres', runtime };
    const pgPin = sha256(JSON.stringify([pg.id, pg.argv, pg.fixture_sha256, [runtime.profile, runtime.image]]));
    const probe = createPotetoQaProbe({ manifest, command, streamArchive,
      readFile: () => Buffer.from('fixture'),
      loadRegistration: () => ({ case: pg, registration: { case_pin: { kind: 'sha256', value: pgPin } } }),
    });

    await expect(probe(request(mapped(criterion)))).rejects.toThrow('poteto_qa_probe_runtime_oom');
    expect(command).toHaveBeenCalledWith('/opt/homebrew/bin/docker',
      ['rm', '--force', expect.stringMatching(/^poteto-qa-/)]);
  });

  it('80,097,280 字节归档不进入 4 MiB command 缓冲并通过 stdin 送入只读容器', async () => {
    const { calls, command, streamArchive, criterion, manifest } = fixture();
    streamArchive.mockResolvedValue({ sourceCode: 0, code: 0, stdout: Buffer.from('ok\n'),
      stderr: Buffer.alloc(0), sourceBytes: 80_097_280 });
    const probe = createPotetoQaProbe({ manifest, command, streamArchive,
      readFile: () => Buffer.from('fixture') });

    await expect(probe(request(mapped(criterion)))).resolves.toMatchObject({
      observations: [{ passed: true }],
    });
    expect(command.mock.calls.some(([bin, args]) => bin === '/usr/bin/git' && args.includes('archive'))).toBe(false);
    expect(calls.some(([, args]) => args?.[0] === 'cp')).toBe(false);
  });

  it.each(['created', 'running', 'dead'])('容器状态为 %s 时不采信退出码', async status => {
    const { command, streamArchive, criterion, manifest } = fixture();
    command.mockImplementation(async (_bin, args) => {
      if (args[2] === 'remote') return { code: 0, stdout: Buffer.from('https://github.com/perfectuser21/cecelia.git\n') };
      if (args[2] === 'fetch') return { code: 0, stdout: Buffer.alloc(0) };
      if (args[0] === 'create' || args[0] === 'rm') return { code: 0, stdout: Buffer.alloc(0) };
      if (args[0] === 'inspect') return { code: 0,
        stdout: Buffer.from(JSON.stringify({ Status: status, ExitCode: 0 })) };
      throw new Error('unexpected command');
    });
    const probe = createPotetoQaProbe({ manifest, command, streamArchive,
      readFile: () => Buffer.from('fixture') });
    await expect(probe(request(mapped(criterion)))).rejects.toThrow('poteto_qa_probe_exit_unconfirmed');
  });

  it('来源不是已验证的同仓 GitHub origin 时，在归档或容器启动前失败', async () => {
    const { command, streamArchive, criterion, manifest } = fixture();
    command.mockImplementationOnce(async () => ({ code: 0, stdout: Buffer.from('git@github.com:attacker/fork.git\n') }));
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, readFile: () => Buffer.from('fixture') });
    await expect(probe(request(mapped(criterion)))).rejects.toThrow('poteto_qa_probe_repository_origin_untrusted');
    expect(streamArchive).not.toHaveBeenCalled();
    expect(command.mock.calls.some(([, args]) => args?.[0] === 'create')).toBe(false);
  });

  it.each([
    ['候选自报用例', ['candidate supplied']],
    ['无验收用例', []],
  ])('%s 时拒绝执行', async (_label, criteria) => {
    const { command, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, readFile: () => Buffer.from('fixture') });
    await expect(probe(request(criteria))).rejects.toThrow('poteto_qa_probe_criteria_untrusted');
    expect(command.mock.calls.some(([, args]) => args?.[0] === 'create')).toBe(false);
  });

  it('只按受保护 repo + criterion + case 映射选择用例，合法但无关的 case 不能借用', async () => {
    const { command, streamArchive, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, readFile: () => Buffer.from('fixture') });
    await expect(probe(request([{ criterion }]))).resolves.toMatchObject({
      observations: [{ criterion, passed: true }],
    });
    await expect(probe(request([{ criterion: '常规任务缺失的验收项' }])))
      .rejects.toThrow('poteto_qa_probe_coverage_missing:常规任务缺失的验收项');
    await expect(probe(request([{ criterion, case_id: 'bluegreen-public-key' }])))
      .rejects.toThrow('poteto_qa_probe_criteria_untrusted');
  });

  it('按 repo + task + frozen criterion 读回固定摘要登记，拒绝跨任务借用与合法 case 偷换', async () => {
    const { command, streamArchive, criterion, manifest } = fixture();
    manifest.cases.push({ ...manifest.cases[0], id: 'unrelated-case', criterion: '无关冻结标准',
      fixture: '/protected/unrelated.sh' });
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, readFile: () => Buffer.from('fixture') });
    await expect(probe(request([{ criterion }]))).resolves.toMatchObject({
      observations: [{ criterion, case_id: 'bluegreen-public-key', passed: true }],
    });
    await expect(probe({ ...request([{ criterion }]), task_id: '330ba393-1947-434b-9d8d-06b2d55630d1' }))
      .rejects.toThrow(`poteto_qa_probe_coverage_missing:${criterion}`);
    manifest.registrations[0].case_id = 'unrelated-case';
    await expect(probe(request([{ criterion }]))).rejects.toThrow('poteto_qa_probe_registration_mismatch');
  });

  it('登记摘要或候选提交变化时拒绝复用旧用例', async () => {
    const { command, streamArchive, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, readFile: () => Buffer.from('fixture') });
    manifest.registrations[0].case_pin.value = 'f'.repeat(64);
    await expect(probe(request([{ criterion }]))).rejects.toThrow('poteto_qa_probe_registration_mismatch');
    manifest.registrations[0] = { ...manifest.registrations[0],
      case_pin: { kind: 'sha256', value: caseDigest(manifest.cases[0]) } };
    await expect(probe({ ...request([{ criterion }]), candidate_revision: 'b'.repeat(40) }))
      .rejects.toThrow(`poteto_qa_probe_coverage_missing:${criterion}`);
  });

  it('拒绝没有实际装载机制的 Git revision case pin', () => {
    const { manifest } = fixture();
    manifest.registrations[0].case_pin = { kind: 'git_revision', value: 'a'.repeat(40) };
    expect(() => createPotetoQaProbe({ manifest })).toThrow('poteto_qa_probe_manifest_invalid');
  });

  it('持续读取已验签的 v1 清单，其中记录只有 criterion 而没有 id', async () => {
    const { command, streamArchive, criterion, manifest } = fixture();
    manifest.schema_version = 'poteto-qa-cases/v1';
    delete manifest.registrations;
    delete manifest.cases[0].id;
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, readFile: () => Buffer.from('fixture') });
    await expect(probe(request([{ criterion }]))).resolves.toMatchObject({
      observations: [{ criterion, passed: true }],
    });
  });

  it('fixture 被替换时在创建容器前拒绝', async () => {
    const { command, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, readFile: () => Buffer.from('changed') });
    await expect(probe(request(mapped(criterion)))).rejects.toThrow('poteto_qa_probe_fixture_changed');
    expect(command.mock.calls.some(([, args]) => args?.[0] === 'create')).toBe(false);
  });

  it('从独立登记目录加载新 Task，用例不写回旧 manifest', async () => {
    const { command, streamArchive, criterion, manifest } = fixture();
    const registration = manifest.registrations[0];
    const registeredCase = manifest.cases[0];
    manifest.schema_version = 'poteto-qa-cases/v2';
    manifest.cases = [{ ...registeredCase, id: 'legacy-case', criterion: '历史用例' }];
    delete manifest.registrations;
    const loadRegistration = vi.fn(() => ({ case: registeredCase, registration }));
    const probe = createPotetoQaProbe({ manifest, command, streamArchive, loadRegistration,
      readFile: () => Buffer.from('fixture') });

    await expect(probe(request(mapped(criterion)))).resolves.toMatchObject({
      observations: [{ criterion, case_id: 'bluegreen-public-key', passed: true }],
    });
    expect(loadRegistration).toHaveBeenCalledWith({ repo: 'perfectuser21/cecelia', task_id: TASK_ID,
      criterion, candidate_revision: 'a'.repeat(40) });
    expect(manifest.cases).toHaveLength(1);
  });

  it('现役 9 条 v1 用例仍按 criterion 读取', async () => {
    const { command, streamArchive, manifest } = fixture();
    manifest.schema_version = 'poteto-qa-cases/v1';
    delete manifest.registrations;
    manifest.cases = Array.from({ length: 9 }, (_, index) => ({
      criterion: `历史标准 ${index + 1}`, argv: ['bash', '/poteto-qa-case'],
      fixture: `/protected/legacy-${index + 1}.sh`, fixture_sha256: sha256('fixture'),
    }));
    const probe = createPotetoQaProbe({ manifest, command, streamArchive,
      readFile: () => Buffer.from('fixture') });
    await expect(probe(request(manifest.cases.map(({ criterion }) => ({ criterion })))))
      .resolves.toMatchObject({ observations: expect.arrayContaining([
        expect.objectContaining({ criterion: '历史标准 1', passed: true }),
        expect.objectContaining({ criterion: '历史标准 9', passed: true }),
      ]) });
  });

  it.each([
    ['错 SHA', value => ({ ...value, revision: 'not-a-sha' })],
    ['错输入', value => ({ ...value, stdin_sha256: '0'.repeat(64) })],
    ['额外字段', value => ({ ...value, command: 'candidate supplied' })],
  ])('%s 时拒绝', async (_label, change) => {
    const { command, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, readFile: () => Buffer.from('fixture') });
    await expect(probe(change(request(mapped(criterion))))).rejects.toThrow(/poteto_qa_probe_/);
    expect(command).not.toHaveBeenCalled();
  });
});
