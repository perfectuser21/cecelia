import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { codingStageReceipt } from '../../../packages/brain/src/routes/__tests__/helpers/coding-pathway-receipt.js';
import contract from '../../../packages/brain/scripts/fleet-worker/qa-author-contract.cjs';
import { compareCli } from '../../../packages/brain/scripts/fleet-worker/poteto-qa-direct-tool.mjs';
import { verifyDirectCli } from '../../../packages/brain/scripts/fleet-worker/poteto-qa-direct.mjs';

function fixture() {
  const id = randomUUID();
  const result = codingStageReceipt(id);
  const selection = result.coding_pathway_selection;
  selection.acceptance = selection.acceptance.slice(0, 1);
  result.coding_pathway_stage_verification.pending_criteria = [];
  const candidate = result.ship_candidate;
  const branch = 'cp-1234-test';
  const task = { id, status: 'in_progress', task_type: 'dev', claimed_by: candidate.actor, result,
    executor_kind: 'headed-session', payload: { repo: 'cecelia', branch, work_kind: 'coding_mutation',
      headed_manual: 'true', routing_receipt_id: randomUUID(), base_sha: 'b'.repeat(40) } };
  const pin = { task_id: id, repo: candidate.repo, pr: candidate.pr_number, head: candidate.head_sha,
    base: task.payload.base_sha, criteria_sha256: contract.criteriaDigest(selection.acceptance) };
  const pull = { ...pin, base_ref: 'refs/heads/main', head_ref: branch, state: 'OPEN', merged: false };
  const runs = [];
  const host = { actor: 'codex:qa', entry: 'cli.mjs', image: 'sha256:' + 'c'.repeat(64),
    ledger: { readTask: async () => task, readPullRequest: async () => pull },
    runSession: async request => {
      const args = { args: f.args ?? ['show'], stdin: '用户输入' };
      const pair = await compareCli(request, args, async ({ revision, operation }) => {
        runs.push({ revision, operation });
        return revision === pin.base ? { code: 1, stdout: '', stderr: '旧行为' } : f.output;
      });
      const receipt = JSON.stringify(pair);
      const call = { id: '1', type: 'mcp_tool_call', server: 'direct', tool: 'compare_cli', arguments: args };
      const assessment = { digest: pair.digest, verdict: 'PASS',
        checks: [{ criterion: selection.acceptance[0], passed: true, reason: '旧行为变为正常输出' }], ...f.answer };
      const events = [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
        { type: 'item.started', item: call },
        { type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: receipt }] } } },
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(assessment) } },
        { type: 'turn.completed' }];
      f.change?.(events);
      return { stdout: events.map(row => JSON.stringify(row)).join('\n'), receipt };
    } };
  const f = { task, pull, host, pin, runs, output: { code: 0, stdout: '实际输出', stderr: '' },
    run: () => verifyDirectCli(pin, host) };
  return f;
}

it('一名独立验收者直接用相同 CLI 操作得到两版结果，无需用例或审批', async () => {
  const f = fixture();
  const report = await f.run();
  expect(report.verdict).toBe('PASS');
  expect(f.runs.map(run => run.revision)).toEqual([f.pin.base, f.pin.head]);
  expect(f.runs[0].operation).toEqual(f.runs[1].operation);
  expect(report.evidence.base.stderr).toBe('旧行为');
  expect(report.evidence.head.stdout).toBe('实际输出');
  expect(f.task.result).not.toHaveProperty('independent_e2e');
});

it('开发者、已有拒绝、漂移、缺运行或证据不一致不能通过', async () => {
  for (const change of [
    f => { f.host.actor = f.task.claimed_by; },
    f => { f.task.result.coding_pathway_qa_failure = { exit_code: 88 }; },
    f => { f.change = () => { f.pull.head = 'd'.repeat(40); }; },
    f => { f.change = () => { f.pull.base = 'd'.repeat(40); }; },
    f => { f.change = events => events.splice(2, 2); },
    f => { f.change = events => events.splice(1, 0, { type: 'item.started', item: { type: 'tool_call', tool: 'exec' } }); },
    f => { f.change = events => events.splice(1, 0, ...events.splice(2, 2)); },
    f => { f.args = ['--help']; f.output.stdout = 'Usage: cli --help'; },
    f => { f.answer = { digest: 'a'.repeat(64) }; },
    f => { f.answer = { checks: [] }; },
    f => { f.output.stdout = ' '; },
    f => { f.answer = { verdict: 'PASS+NOTES' }; },
  ]) {
    const f = fixture();
    change(f);
    await expect(f.run()).rejects.toThrow();
  }
});

it('保留附注和失败，候选非零即使模型误判也失败', async () => {
  const f = fixture();
  f.answer = { verdict: 'PASS+NOTES', notes: '旧版退出码为 1' };
  await expect(f.run()).resolves.toMatchObject(f.answer);
  f.output.code = 1;
  await expect(f.run()).resolves.toMatchObject({ verdict: 'FAIL' });
  f.output.code = 0;
  f.answer = { verdict: 'FAIL' };
  await expect(f.run()).resolves.toMatchObject(f.answer);
});

import { generateKeyPairSync, sign } from 'node:crypto';
import { readIndependentE2E } from '../../../packages/brain/src/lib/poteto-independent-e2e.js';

async function signedFixture(f) {
  const { issueDirectCli } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-direct.mjs');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const read = (pending = [], authority = null) => readIndependentE2E(f.task, f.pin, publicKey, pending, authority);
  const submit = async () => issueDirectCli(f.pin, f.host, privateKey);
  const writeProof = vi.fn(async ({ independent_e2e }) => {
    f.task.result.independent_e2e = independent_e2e;
    return read()?.verdict === 'PASS' || read()?.verdict === 'PASS+NOTES';
  });
  f.host.ledger.writeProof = writeProof;
  const replace = proof => {
    const bytes = Buffer.from(JSON.stringify(proof));
    f.task.result.independent_e2e = { body: bytes.toString('base64url'),
      signature: sign(null, bytes, privateKey).toString('base64url') };
  };
  return { submit, read, writeProof, replace };
}

it('独立实跑经既有验签读回，保留单会话和两版绑定，拒绝错误、缺证及篡改', async () => {
  const f = fixture();
  const { submit, read, writeProof, replace } = await signedFixture(f);
  f.answer = { verdict: 'PASS+NOTES', notes: '仅离线' };
  const envelope = await submit();
  expect(writeProof).toHaveBeenCalledTimes(1);
  expect(read()).toMatchObject({ verdict: 'PASS+NOTES', pending_criteria: [], base: f.pin.base, head: f.pin.head });
  const json = Buffer.from(envelope.body, 'base64url').toString();
  expect(json).not.toContain('用户输入');
  expect(json).not.toContain('实际输出');
  expect(read(['待核实'])).toBeNull();
  expect(read([], { layers: [] })).toBeNull();
  f.task.result.independent_e2e = { ...envelope, body: envelope.body + 'A' };
  expect(read()).toBeNull();
  for (const change of [
    p => { p.actor = f.task.claimed_by; }, p => { p.verdict = 'FAIL'; },
    p => { p.head.code = 1; }, p => { p.base.revision = f.pin.head; },
    p => { delete p.base.output_sha256; }, p => { p.checks = []; },
    p => { p.head.input_sha256 = '0'.repeat(64); }, p => { delete p.thread_id; },
    p => { p.task_id = randomUUID(); }, p => { p.notes = ''; },
  ]) {
    const p = JSON.parse(json);
    change(p);
    replace(p);
    expect(read()).toBeNull();
  }
  replace(JSON.parse(json));
  f.task.result.coding_pathway_qa_failure = { exit_code: 88 };
  expect(read()).toBeNull();
});

it('失败不提交、回执未确认不返回成功', async () => {
  const failed = fixture();
  failed.output.code = 1;
  const bad = await signedFixture(failed);
  await expect(bad.submit()).rejects.toThrow('direct_qa_failed');
  expect(bad.writeProof).not.toHaveBeenCalled();
  const missing = await signedFixture(fixture());
  missing.writeProof.mockResolvedValue(false);
  await expect(missing.submit()).rejects.toThrow('direct_qa_write_unconfirmed');
});
