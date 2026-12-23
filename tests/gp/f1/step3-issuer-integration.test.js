import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readIndependentE2E } from '../../../packages/brain/src/lib/poteto-independent-e2e.js';
import { beforeAll, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 与断网快照使用同一个 Node 进程入口。每个进程独立的环境和回环 HTTP 不影响测试宿主。
const image=process.env.POTETO_DIRECT_TEST_IMAGE;
let run;
beforeAll(() => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  run = spawnSync(process.execPath, ['tests/gp/f1/step3-issuer-snapshot.cjs'], {
    cwd: root, env: { LANG: 'C.UTF-8', ...(image && { POTETO_DIRECT_TEST_IMAGE: image, HOME: process.env.HOME }) },
    encoding: 'utf8', timeout: image ? 120000 : 15000,
  });
}, image ? 125000 : 20000);

it.each(['旧版','单会话','受管入口','自验','漂移','失败','命令失败','原单未决','缺证','未决','旧拒绝','写入前拒绝','受保护重验'])('统一签发及读回 %s', mode => {
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.split('\n')).toContain('核验通过 ' + mode);
});

it('拒绝未决、缺证、身份变化和迟到的拒绝，且不调用写入端', () => {
  const check = spawnSync(process.execPath, ['tests/gp/f1/step3-issuer-route-denials.cjs'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)), env: { LANG: 'C.UTF-8' },
    encoding: 'utf8', timeout: 15000,
  });
  expect(check.error).toBeUndefined();
  expect(check.status, check.stderr).toBe(0);
  expect(check.stdout.split('核验通过 ').length - 1).toBe(24);
}, 20000);

// 兼容性测试只依赖两版都有的读接口。用临时密钥签隔离样本，不依赖新版签发器。
const hash = value => createHash('sha256').update(value).digest('hex');
const identity = { repo: 'perfectuser21/cecelia', pr: 41, base: 'b'.repeat(40), head: 'a'.repeat(40) };
const taskId = '00000000-0000-4000-8000-000000000001';
const branch = 'cp-isolated-replay';
const selection = { actor: 'dev', playbook: 'bug-fix', source_revision: 'f'.repeat(40),
  intent: '对照相同输入的输出', acceptance: ['显示总数'] };
const common = { task_id: taskId, ...identity, development_actor: selection.actor, development_run_id: null,
  playbook: selection.playbook, source_revision: selection.source_revision, verdict: 'PASS',
  qa_run_id: '00000000-0000-4000-8000-000000000002' };
const thread = '00000000-0000-4000-8000-000000000003';
const input = hash('count rows');
const side = (revision, stdout) => ({ revision, code: 0, input_sha256: input, output_sha256: hash(stdout) });
const direct = { ...common, schema_version: 'poteto-direct-cli-e2e/v1', branch, actor: 'qa',
  thread_id: thread, events_sha256: hash('compare'), digest: hash('summary'), input_sha256: input,
  base: side(identity.base, '0'), head: side(identity.head, '2'), intent_sha256: hash(selection.intent),
  criteria_sha256: hash(JSON.stringify(selection.acceptance)),
  checks: [{ criterion_sha256: hash(selection.acceptance[0]), passed: true, reason_sha256: hash('2 rows') }] };
const legacy = { ...common, schema_version: 'poteto-independent-e2e/v1', qa_actor: 'qa',
  codex: { base: { thread_id: thread, events_sha256: hash('old'), verdict: 'FAIL' },
    head: { thread_id: '00000000-0000-4000-8000-000000000004', events_sha256: hash('new'), verdict: 'PASS' } },
  evidence: [{ criterion: selection.acceptance[0], input_sha256: input,
    base: { observation: '0', sha256: hash('0') }, head: { observation: '2', sha256: hash('2') } }] };

function read(claims, prior = {}) {
  const keys = generateKeyPairSync('ed25519');
  const body = Buffer.from(JSON.stringify(claims));
  const independent_e2e = { body: body.toString('base64url'),
    signature: sign(null, body, keys.privateKey).toString('base64url') };
  const task = { id: taskId, claimed_by: selection.actor, payload: { branch }, result: {
    coding_pathway_selection: selection, independent_e2e, ...prior,
    ship_candidate: { task_id: taskId, actor: selection.actor, repo: identity.repo,
      pr_number: identity.pr, head_sha: identity.head } } };
  return readIndependentE2E(task, identity, keys.publicKey);
}

it('旧双会话凭证仍可读，旧凭证自验仍然拒绝', () => {
  expect(read(legacy)).toMatchObject({ verdict: 'PASS', pending_criteria: [] });
  expect(read({ ...legacy, qa_actor: selection.actor })).toBeNull();
});
it('同一读接口接受独立单会话双版凭证，核对两次执行的输入与身份', () => {
  expect(read(direct)).toEqual(read(legacy));
  expect(read(direct)).toMatchObject({ verdict: 'PASS', qa_actor: 'qa', pending_criteria: [] });
  expect(read({ ...direct, actor: selection.actor })).toBeNull();
  expect(read({ ...direct, head: { ...direct.head, input_sha256: hash('different') } })).toBeNull();
  expect(read({ ...direct, base: undefined })).toBeNull();
  expect(read({ ...direct, verdict: 'FAIL' })).toBeNull();
  expect(read(direct, { coding_pathway_qa_failure: { exit_code: 88 } })).toBeNull();
});
