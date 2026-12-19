import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codingPathwayMutationError, hasCompleteCodingPathwayEvidence, managedCiRecoveryMutationError } from '../../lib/coding-pathway-completion.js';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
import { issueToonflowPostMerge, potetoQaObservationDigest } from '../../../scripts/fleet-worker/poteto-qa-issuer.mjs';
import { createPotetoQaLedger } from '../../../scripts/fleet-worker/poteto-qa-ledger.mjs';
import { readToonflowMergedRevision } from '../../lib/central-toonflow-merge.js';
import { codingStageReceipt } from './helpers/coding-pathway-receipt.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const hash = value => createHash('sha256').update(value).digest('hex');
const signProof = value => {
  const bytes = Buffer.from(JSON.stringify(value));
  return { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
};
const task_id = 'd24c6e6c-f74b-4bdf-8ce2-f1a6783eeb54';
const devRun = '7ef5a4a6-55b4-4fa2-bc8d-eec909e5bd50';
const preRun = '339ec0ac-d503-4ba8-9ad7-bcb7dda1bb24';
const postRun = 'c87ce00c-3443-4ab1-be5d-2ba9c975eab6';
const repo = 'perfectuser21/zenithjoy-toonflow';
const base = '212a1c1909971221b805c689781ec62c47c6891c';
const head = '648f6b475f8dade41412772b0219d4aec0d0a311';
const merge_sha = '01e80cef0ffd4f54435bb192b2046c09a809cc47';
const merge_tree = '26366d18a2df94c97e68115ebee9ce3edd4cd773';
const branch = 'cp-toonflow-postmerge';
const pr = 121;
const pr_url = `https://github.com/${repo}/pull/${pr}`;
const endpoint = '/coding-merge/candidate/independent/post-merge';
const development_actor = 'brain-tick-7';
const qa_actor = 'codex:protected-qa';
const code = (thread_id, verdict = 'PASS') => ({ thread_id, verdict, events_sha256: hash(thread_id) });
const caseReceipt = { observation: 'exit=0', sha256: hash('protected observation'),
  case_id: 'trusted-postmerge-fixture', case_pin: { kind: 'sha256', value: hash('protected case') } };

function fixture() {
  const result = codingStageReceipt(task_id);
  const { coding_pathway_selection: selection, ship_candidate: candidate, coding_pathway_stage_verification: stage } = result;
  const source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  Object.assign(selection, { actor: development_actor, source_revision });
  Object.assign(candidate, { repo, pr_number: pr, pr_url, head_sha: head, actor: development_actor });
  Object.assign(stage, { head_sha: head, pr_url, actor: development_actor, source_revision });
  const binding = { task_id, repo, pr, base, head, development_run_id: devRun, development_actor,
    playbook: selection.playbook, source_revision };
  result.independent_e2e = signProof({ schema_version: 'poteto-independent-e2e/v1', ...binding, qa_run_id: preRun, qa_actor,
    verdict: 'PASS', codex: { base: code('d915db1f-fa5b-40a7-a79a-d4ce596fbeda', 'FAIL'),
      head: code('62ea5d19-8ac4-4df9-bfe0-bbbfd723abd3') },
    evidence: [{ criterion: selection.acceptance[0], input_sha256: hash('pre'), base: caseReceipt, head: caseReceipt },
      ...stage.pending_criteria.map(criterion => ({ criterion, pending: 'after_merge' }))] });
  result.toonflow_coding_qa_verified = { task_id, repo, pr_url, base, head, run_id: devRun, signature: result.independent_e2e.signature };
  result.ship_terminal = { task_id, schema_version: 1, actor: development_actor, repo, pr_number: pr, pr_url,
    head_sha: head, pr_state: 'MERGED', merge_sha, pending_criteria: stage.pending_criteria };
  const task = { id: task_id, status: 'in_progress', task_type: 'codex_dev', claimed_by: development_actor, executor_kind: 'external-worker',
    payload: { repo: 'zenithjoy-toonflow', base_repo: repo, branch, base_sha: base, base_ref: 'refs/heads/master',
      map_scope: ['toonflow_managed_coding'], current_run_id: devRun, work_kind: 'coding_mutation' }, result };
  const proof = { schema_version: 'poteto-toonflow-post-merge/v1', ...binding, merge_sha, merge_tree,
    qa_run_id: postRun, qa_actor, pre_merge_signature_sha256: hash(result.independent_e2e.signature),
    input_sha256: hash('post'), codex: code('ba1a3bb7-f2a0-4eb7-b86b-9bb9016fb49e'),
    evidence: stage.pending_criteria.map(criterion => ({ criterion, ...caseReceipt })) };
  const repository = { id: 1454083484, full_name: repo, default_branch: 'master' };
  const pull = { number: pr, html_url: pr_url, state: 'closed', merged: true, draft: false,
    merge_commit_sha: merge_sha, merged_at: '2026-12-05T00:30:00Z',
    head: { sha: head, ref: branch, repo: repository }, base: { sha: base, ref: 'master', repo: repository } };
  const commit = { sha: merge_sha, tree: { sha: merge_tree }, parents: [{ sha: base }] };
  return { task, proof, pull, commit };
}

describe('Toonflow 受保护的合并后验收写回', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'fixture-internal-token');
    vi.stubEnv('TOONFLOW_POTETO_BRAIN_TOKEN', 'fixture-scoped-token');
    vi.stubEnv('GITHUB_TOKEN', 'fixture-github-token');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('通过真实账本读取合并后的 PR 和提交', async () => {
    const f = fixture();
    const fetchFn = vi.fn(async url => Response.json(url.pathname.endsWith(`/pulls/${pr}`) ? f.pull : f.commit));
    const ledger = createPotetoQaLedger({ brainUrl: 'http://localhost:5221', brainToken: 'test', githubToken: 'test', fetchFn });
    await expect(readToonflowMergedRevision({ repo, pr, base, head }, branch, ledger.readGitHub, merge_sha))
      .resolves.toEqual({ merge_sha, merge_tree });
    expect(fetchFn.mock.calls.map(([url]) => url.href)).toEqual([
      `https://api.github.com/repos/${repo}/pulls/${pr}`,
      `https://api.github.com/repos/${repo}/git/commits/${merge_sha}`,
    ]);
    for (const [, options] of fetchFn.mock.calls) {
      expect(options.redirect).toBe('error');
      expect(options.headers.authorization).toBe('Bearer test');
    }
  });

  function setup(f, { race = false } = {}) {
    const query = vi.fn(async (sql, params) => {
      if (sql.includes('SELECT')) return { rows: [structuredClone(f.task)] };
      if (sql.includes('UPDATE')) {
        if (race) return { rows: [] };
        f.task.result = { ...f.task.result, ...JSON.parse(params[1]) };
        return { rows: [{ result: structuredClone(f.task.result) }] };
      }
      throw new Error('unexpected database action');
    });
    const readGitHub = vi.fn(async url => Response.json(String(url).endsWith('/pulls/121') ? f.pull
      : String(url).endsWith('/git/commits/' + head) ? { sha: head, tree: { sha: merge_tree } } : f.commit));
    vi.stubGlobal('fetch', readGitHub);
    const app = express();
    app.use(express.json());
    app.use('/coding-merge', createCodingMergeGateRouter({ pool: { query }, independentPublicKey: publicKey }));
    const send = (proof, header = 'X-Internal-Token', token = 'fixture-internal-token') =>
      request(app).post(endpoint).set(header, token).send({ task_id, post_merge: proof });
    return { send, query, readGitHub };
  }

  it('仅写入真实 squash 和签名覆盖的验收，并允许原收据重放', async () => {
    const f = fixture();
    const original = structuredClone(f.task.result);
    const { send, query, readGitHub } = setup(f);
    expect(hasCompleteCodingPathwayEvidence(f.task)).toBe(false);
    const receipt = signProof(f.proof);
    await send(receipt).expect(200);
    expect(hasCompleteCodingPathwayEvidence(f.task)).toBe(true);
    expect(f.task.result.coding_pathway_verification.evidence.map(item => item.criterion))
      .toEqual(original.coding_pathway_selection.acceptance);
    expect(f.task.result.coding_pathway_stage_verification).toEqual(original.coding_pathway_stage_verification);
    expect(f.task.result.ship_candidate.evidence.slice(0, 1)).toEqual(original.ship_candidate.evidence);
    expect(f.task.result.independent_e2e).toEqual(original.independent_e2e);
    expect(f.task.status).toBe('in_progress');
    expect(readGitHub.mock.calls.some(([url]) => String(url).endsWith('/git/commits/' + merge_sha))).toBe(true);
    await send(receipt).expect(200);
    expect(query.mock.calls.filter(([sql]) => sql.includes('UPDATE'))).toHaveLength(1);
  });

  it.each([true, false])('签发器只在实际合并 SHA 的全部探针通过时写入 %s', async passed => {
    const f = fixture();
    const { send } = setup(f);
    const readGitHub = vi.fn(async path => path.endsWith('/pulls/121') ? f.pull : f.commit);
    const pin = { task_id, repo, pr, base, head, run_id: postRun };
    const writePostMergeProof = vi.fn(async ({ post_merge }) => (await send(post_merge)).status === 200);
    const runRevision = vi.fn(async request => {
      const observations = request.criteria.map(({ criterion }) => ({
        ...caseReceipt, criterion, bytes: Buffer.from('sandbox output'), passed,
      }));
      const run = { ...request, actor: qa_actor, provider: 'codex', code: 0,
        stdin_sha256: hash(request.stdin), observations };
      return { ...run, stdout: [
        { type: 'thread.started', thread_id: f.proof.codex.thread_id },
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message',
          text: JSON.stringify({ verdict: 'PASS', evidence_sha256: potetoQaObservationDigest(run) }) } },
        { type: 'turn.completed' },
      ].map(item => JSON.stringify(item)).join('\n') };
    });
    const issue = issueToonflowPostMerge({ pin, qaActor: qa_actor }, {
      readTask: async () => structuredClone(f.task), readGitHub, runRevision, writePostMergeProof, signingKey: privateKey,
    });
    if (passed) await issue;
    else await expect(issue).rejects.toThrow('poteto_qa_observation_invalid');
    expect(runRevision).toHaveBeenCalledTimes(1);
    expect(runRevision).toHaveBeenCalledWith(expect.objectContaining({ repo, task_id, revision: merge_sha,
      candidate_revision: head, qa_run_id: postRun,
      criteria: f.task.result.ship_terminal.pending_criteria.map(criterion => ({ criterion })) }));
    expect(writePostMergeProof).toHaveBeenCalledTimes(Number(passed));
    expect(hasCompleteCodingPathwayEvidence(f.task)).toBe(passed);
  });

  it.each([
    ['任务', f => { f.proof.task_id = preRun; }],
    ['开发运行', f => { f.proof.development_run_id = preRun; }],
    ['验收执行者', f => { f.proof.qa_actor = development_actor; }],
    ['签名链', f => { f.proof.pre_merge_signature_sha256 = hash('other proof'); }],
    ['候选', f => { f.proof.head = base; }],
    ['原 DoD 缺证', f => { f.proof.evidence.pop(); }],
    ['合并父提交', f => { f.commit.parents[0].sha = head; }],
    ['合并树', f => { f.commit.tree.sha = base; }],
    ['未合并', f => { f.pull.merged = false; }],
  ])('拒绝不匹配的%s', async (_reason, mutate) => {
    const f = fixture();
    mutate(f);
    const { send, query } = setup(f);
    await send(signProof(f.proof)).expect(409);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE'))).toBe(false);
  });

  it('普通任务更新无法替原候选补证或代写后置签名', () => {
    const { task, proof } = fixture();
    const pending = task.result.coding_pathway_stage_verification.pending_criteria;
    const changes = { ...task.result.coding_pathway_stage_verification, pending_criteria: pending.slice(1) };
    expect(codingPathwayMutationError(task, { coding_pathway_stage_verification: changes })).toMatchObject({
      code: 'TOONFLOW_POST_MERGE_RESERVED',
    });
    expect(codingPathwayMutationError(task, { coding_pathway_verification: {} })).toMatchObject({
      code: 'TOONFLOW_POST_MERGE_RESERVED',
    });
    expect(managedCiRecoveryMutationError({ toonflow_post_merge_verification: signProof(proof) })).toBeTruthy();
  });

  it('拒绝篡改、产品限权凭据和并发变化', async () => {
    const f = fixture();
    const { send, query } = setup(f, { race: true });
    const receipt = signProof(f.proof);
    await send(receipt, 'X-Toonflow-Poteto-Brain-Token', 'fixture-scoped-token').expect(401);
    await send({ ...receipt, body: signProof({ ...f.proof, merge_sha: base }).body }).expect(409);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE'))).toBe(false);
    await send(receipt).expect(409);
    expect(hasCompleteCodingPathwayEvidence(f.task)).toBe(false);
  });
});
