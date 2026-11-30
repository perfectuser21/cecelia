vi.mock('../../lib/task-completion-pr.js',()=>({verifyTaskCompletionPr:async task=>{if(task.pr_url&&!task.pr_merged_at)throw Object.assign(Error('PR_NOT_MERGED'),{code:'PR_NOT_MERGED',pr_url:task.pr_url});return null;}}));
/** 通用完成合同：审核approved，PR核验边界确认合并；无PR任务及终态幂等补写保留。 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { codingCandidateReceipt, codingReceipt, codingStageReceipt } from './helpers/coding-pathway-receipt.js';

const mockQuery = vi.fn();
const mockBlockTask = vi.fn().mockResolvedValue({ success: true });


vi.mock('../../db.js', async () => ({
  default:(await import('./helpers/task-mutation-pool.js')).taskMutationFixturePool((...args)=>mockQuery(...args)),
}));

vi.mock('../../task-updater.js', () => ({
  blockTask: (...args) => mockBlockTask(...args),
}));

describe('PATCH /api/brain/tasks/:task_id — completed 状态硬闸 [BEHAVIOR]', () => {
  let app;

  beforeEach(async () => {
    vi.resetModules();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
    mockBlockTask.mockClear();
    mockBlockTask.mockResolvedValue({ success: true });
    app = express();
    app.use(express.json());
    const { default: router } = await import('../tasks.js');
    app.use('/api/brain', router);
  });

  // ── Rule 1: review_required=true + review_status=pending → 拒绝 ─────────────

  it('Rule1: review_required=true + review_status=pending → 422 REVIEW_NOT_APPROVED', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'task-rr-1', status: 'in_progress',
        task_type: 'dev', review_required_raw: 'true', review_status: 'pending',
        pr_url: null, pr_merged_at: null,
      }],
    });

    const res = await request(app)
      .patch('/api/brain/tasks/task-rr-1')
      .send({ status: 'completed' });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('REVIEW_NOT_APPROVED');
    expect(res.body.current_review_status).toBe('pending');
  });

  // ── liveness probe 误杀回归（2026-07-19 实锤复现）────────────────────────
  // 根因链条：Rule1/2 拒绝(422)后任务原地留在 in_progress，headless 容器进程随后
  // 退出，executor.js:probeTaskLiveness()（WHERE status='in_progress'）把它当"进程
  // 消失=死了"，requeueTask 完整重新派发——产出多个重复 PR（dc69c8df 任务实测复现
  // 4106→4108→4112 三个几乎相同实现）。修法：拒绝的同时把任务转 blocked（task-updater.js
  // 现成的 blockTask，liveness probe 只扫 in_progress，不会再碰到它），PR 真正合并后
  // 由 engine-pr-watchdog 的终态 PATCH 重新尝试，此时 pr_merged_at 有值，Rule2 放行。

  it('Rule1拒绝(422)时应把任务转blocked，避免liveness probe误判死亡重跑', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'task-rr-1', status: 'in_progress',
        task_type: 'dev', review_required_raw: 'true', review_status: 'pending',
        pr_url: null, pr_merged_at: null,
      }],
    });

    const res = await request(app)
      .patch('/api/brain/tasks/task-rr-1')
      .send({ status: 'completed' });

    expect(res.status).toBe(422);
    expect(mockBlockTask).toHaveBeenCalledWith('task-rr-1', expect.objectContaining({
      reason: 'review_not_approved',
    }));
  });

  it('Rule1: review_required=true + review_status=null → 422 REVIEW_NOT_APPROVED', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'task-rr-2', status: 'in_progress',
        task_type: 'dev', review_required_raw: 'true', review_status: null,
        pr_url: null, pr_merged_at: null,
      }],
    });

    const res = await request(app)
      .patch('/api/brain/tasks/task-rr-2')
      .send({ status: 'completed' });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('REVIEW_NOT_APPROVED');
    expect(res.body.current_review_status).toBeNull();
  });

  it('Rule1: review_required=true + review_status=approved → 通过（写 completed）', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'task-rr-3', status: 'in_progress', result: codingCandidateReceipt('task-rr-3'),
          task_type: 'dev', review_required_raw: 'true', review_status: 'approved',
          pr_url: null, pr_merged_at: null,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ status: 'completed', updated_at: 'x' }] });

    const res = await request(app)
      .patch('/api/brain/tasks/task-rr-3')
      .send({ status: 'completed' });

    expect(res.status).toBe(200);
  });

  it('Rule1: review_required=false → 无 review 门槛，可直接完成', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'task-rr-4', status: 'in_progress', result: codingCandidateReceipt('task-rr-4'),
          task_type: 'dev', review_required_raw: 'false', review_status: 'pending',
          pr_url: null, pr_merged_at: null,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ status: 'completed', updated_at: 'x' }] });

    const res = await request(app)
      .patch('/api/brain/tasks/task-rr-4')
      .send({ status: 'completed' });

    expect(res.status).toBe(200);
  });

  // ── Rule 2: pr_url 非空 + pr_merged_at 为空 → 拒绝 ──────────────────────────

  it('Rule2: pr_url 已设置 + pr_merged_at 为 null → 422 PR_NOT_MERGED', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'task-pr-1', status: 'in_progress',
        task_type: 'dev', review_required_raw: null, review_status: null,
        pr_url: 'https://github.com/org/repo/pull/42', pr_merged_at: null,
      }],
    });

    const res = await request(app)
      .patch('/api/brain/tasks/task-pr-1')
      .send({ status: 'completed' });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('PR_NOT_MERGED');
    expect(res.body.pr_url).toBe('https://github.com/org/repo/pull/42');
  });

  it('Rule2拒绝(422)时应把任务转blocked，避免liveness probe误判死亡重跑', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'task-pr-1', status: 'in_progress',
        task_type: 'dev', review_required_raw: null, review_status: null,
        pr_url: 'https://github.com/org/repo/pull/42', pr_merged_at: null,
      }],
    });

    const res = await request(app)
      .patch('/api/brain/tasks/task-pr-1')
      .send({ status: 'completed' });

    expect(res.status).toBe(422);
    expect(mockBlockTask).toHaveBeenCalledWith('task-pr-1', expect.objectContaining({
      reason: 'pr_not_merged',
    }));
  });

  it('正常完成(200)时不应调用blockTask', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'task-pr-2', status: 'in_progress', result: codingCandidateReceipt('task-pr-2'),
          task_type: 'dev', review_required_raw: null, review_status: null,
          pr_url: 'https://github.com/org/repo/pull/43', pr_merged_at: '2026-07-18T10:00:00Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ status: 'completed', updated_at: 'x' }] });

    const res = await request(app)
      .patch('/api/brain/tasks/task-pr-2')
      .send({ status: 'completed' });

    expect(res.status).toBe(200);
    expect(mockBlockTask).not.toHaveBeenCalled();
  });

  it('Rule2: pr_url 已设置 + pr_merged_at 已填充 → 通过（写 completed）', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'task-pr-2', status: 'in_progress', result: codingCandidateReceipt('task-pr-2'),
          task_type: 'dev', review_required_raw: null, review_status: null,
          pr_url: 'https://github.com/org/repo/pull/43', pr_merged_at: '2026-07-18T10:00:00Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ status: 'completed', updated_at: 'x' }] });

    const res = await request(app)
      .patch('/api/brain/tasks/task-pr-2')
      .send({ status: 'completed' });

    expect(res.status).toBe(200);
  });

  it('Rule2: pr_url 为 null → 无 PR 门槛，可直接完成', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'task-pr-3', status: 'in_progress', result: codingCandidateReceipt('task-pr-3'),
          task_type: 'dev', review_required_raw: null, review_status: null,
          pr_url: null, pr_merged_at: null,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ status: 'completed', updated_at: 'x' }] });

    const res = await request(app)
      .patch('/api/brain/tasks/task-pr-3')
      .send({ status: 'completed' });

    expect(res.status).toBe(200);
  });

  // ── 回归哨兵: 普通 dev 任务的 Poteto 证据齐全时可完成 ──────────

  it('回归哨兵: 普通 dev 任务不能用无候选回执冒充完成', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{
      id: 'task-dev-1', status: 'in_progress', result: codingReceipt('task-dev-1'),
      task_type: 'dev', review_required_raw: null, review_status: null,
      pr_url: null, pr_merged_at: null,
    }] });

    const res = await request(app)
      .patch('/api/brain/tasks/task-dev-1')
      .send({ status: 'completed' });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CODING_PATHWAY_VERIFICATION_REQUIRED');
  });

  it.each(['dev', 'codex_dev'])('HTTP 拒绝缺少已保存 PLAY 的 %s', async taskType => {
    mockQuery.mockResolvedValueOnce({ rows: [{
      id: 'task-without-play', status: 'in_progress', task_type: taskType, result: {},
    }] });
    const res = await request(app).patch('/api/brain/tasks/task-without-play')
      .send({ status: 'completed', result: codingReceipt('task-without-play') });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CODING_PATHWAY_SELECTION_REQUIRED');
  });

  it.each([
    ['改写原 PLAY', id => ({ coding_pathway_selection: {
      ...codingReceipt(id).coding_pathway_selection, playbook: 'feature'
    } }), 'CODING_PATHWAY_SELECTION_IMMUTABLE'],
    ['移除验收', () => ({ coding_pathway_verification: null }), 'CODING_PATHWAY_VERIFICATION_INVALID'],
    ['脱离交付候选写验收', id => ({
      coding_pathway_verification: codingReceipt(id).coding_pathway_verification
    }), 'CODING_PATHWAY_VERIFICATION_INVALID'],
  ])('拒绝%s', async (_description, resultFor, code) => {
    const id = 'task-coding-proof';
    mockQuery.mockResolvedValueOnce({ rows: [{
      id, status: 'in_progress', task_type: 'dev', result: {
        coding_pathway_selection: codingReceipt(id).coding_pathway_selection
      },
    }] });
    const res = await request(app).patch('/api/brain/tasks/'+id).send({ result: resultFor(id) });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe(code);
  });

  it('同一候选和已冻结 DoD 的验收可以通过正式 PATCH 写回', async () => {
    const id = 'task-save-proof';
    const result = codingReceipt(id);
    const actor = result.coding_pathway_selection.actor;
    const artifact = { path: '/artifacts/result.json', sha256: 'b'.repeat(64) };
    const candidate = {
      task_id: id, stage: 'candidate', actor, head_sha: 'c'.repeat(40),
      pr_url: 'https://github.com/org/repo/pull/1', evidence: [artifact],
    };
    const verification = {
      ...result.coding_pathway_verification,
      actor, pr_url: candidate.pr_url, head_sha: candidate.head_sha,
      evidence: [{ criterion: result.coding_pathway_selection.acceptance[0], ref: artifact.path, sha256: artifact.sha256 }],
    };
    const patch = { ship_candidate: candidate, coding_pathway_verification: verification };
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id, status: 'in_progress', task_type: 'dev', result: {
        coding_pathway_selection: result.coding_pathway_selection,
      } }] })
      .mockResolvedValueOnce({ rows: [{ status: 'in_progress' }] });
    const res = await request(app).patch('/api/brain/tasks/'+id).send({ result: patch });
    expect(res.status).toBe(200);
    const [, update] = mockQuery.mock.calls.find(([sql]) => sql.includes('UPDATE tasks SET'));
    expect(update).toContain(JSON.stringify(patch));
  });

  it('可信只读路由允许无交付候选的完整验收通过正式 PATCH 写回', async () => {
    const id = 'task-readonly-proof';
    const result = codingReceipt(id);
    result.coding_pathway_selection.playbook = 'investigation';
    result.coding_pathway_selection.intent = '只读核对运行结果，不修改代码';
    result.coding_pathway_verification.playbook = 'investigation';
    mockQuery
      .mockResolvedValueOnce({ rows: [{
        id, status: 'in_progress', task_type: 'dev', routing_receipt_work_kind: 'coding_review', payload: {
          work_kind: 'coding_review', routing_receipt_id: 'trusted-readonly-route',
        }, result: { coding_pathway_selection: result.coding_pathway_selection },
      }] })
      .mockResolvedValueOnce({ rows: [{ status: 'in_progress' }] });

    const response = await request(app).patch('/api/brain/tasks/' + id)
      .send({ result: { coding_pathway_verification: result.coding_pathway_verification } });

    expect(response.status).toBe(200);
  });

  it.each([
    ['缺少待验收项', proof => { proof.pending_criteria.pop(); }],
    ['待验收项重复', proof => { proof.pending_criteria[1] = proof.pending_criteria[0]; }],
    ['候选证据顺序调换', (proof, candidate) => {
      proof.pending_criteria = ['合并后站点验收'];
      const later = { criterion: '合并后镜像验收', ref: '/fixture/image.json', sha256: 'c'.repeat(64) };
      proof.evidence.unshift(later);
      candidate.evidence.push({ path: later.ref, sha256: later.sha256 });
    }],
    ['身份不一致', proof => { proof.pr_url = 'https://github.com/perfectuser21/cecelia/pull/42'; }],
    ['散列不匹配', proof => { proof.evidence[0].sha256 = 'c'.repeat(64); }],
    ['假候选阶段', proof => { proof.stage = 'merged'; }],
  ])('PATCH 拒绝非法阶段凭证（%s）', async (_label, mutate) => {
    const id = 'task-save-stage';
    const { coding_pathway_selection, coding_pathway_stage_verification, ship_candidate } = codingStageReceipt(id);
    mutate(coding_pathway_stage_verification, ship_candidate);
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id, status: 'in_progress', task_type: 'dev', result: { coding_pathway_selection } }] })
      .mockResolvedValueOnce({ rows: [{ status: 'in_progress' }] });
    const response = await request(app).patch('/api/brain/tasks/' + id)
      .send({ result: { coding_pathway_stage_verification, ship_candidate } }).expect(422);
    expect(response.body.code).toBe('CODING_PATHWAY_STAGE_VERIFICATION_INVALID');
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('UPDATE tasks SET'))).toBe(false);
  });

  it('PATCH 保存阶段事实，允许同候选追加完整证据，并且仅在完整凭证已保存后结单', async () => {
    const id = 'task-save-stage-full';
    const { coding_pathway_selection, coding_pathway_stage_verification, ship_candidate } = codingStageReceipt(id);
    const stagePatch = { coding_pathway_stage_verification, ship_candidate };
    const savedStage = { coding_pathway_selection, ...stagePatch };
    const row = result => ({ id, status: 'in_progress', task_type: 'dev', result });
    const endpoint = '/api/brain/tasks/' + id;
    const mockSaved = task => {
      mockQuery.mockResolvedValueOnce({ rows: [task] }).mockResolvedValueOnce({ rows: [task] });
    };

    mockSaved(row({ coding_pathway_selection }));
    await request(app).patch(endpoint).send({ result: stagePatch }).expect(200);

    mockQuery.mockResolvedValueOnce({ rows: [row(savedStage)] });
    const premature = await request(app).patch(endpoint).send({ status: 'completed' }).expect(422);
    expect(premature.body.code).toBe('CODING_PATHWAY_VERIFICATION_REQUIRED');

    mockSaved(row(savedStage));
    const changedHead = { ship_candidate: { ...ship_candidate, head_sha: 'c'.repeat(40) } };
    const staleStage = await request(app).patch(endpoint).send({ result: changedHead }).expect(422);
    expect(staleStage.body.code).toBe('CODING_PATHWAY_STAGE_VERIFICATION_INVALID');
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });

    const {
      stage, pending_criteria, evidence: candidateEvidence, ...identity
    } = coding_pathway_stage_verification;
    const postMergeEvidence = pending_criteria.map((criterion, index) => ({
      criterion, ref: `/fixture/after-merge-${index}.json`, sha256: 'c'.repeat(64),
    }));
    const coding_pathway_verification = { ...identity, verdict: 'pass', evidence: [...candidateEvidence, ...postMergeEvidence] };
    const verifiedCandidate = {
      ...ship_candidate,
      evidence: [...ship_candidate.evidence, ...postMergeEvidence.map(({ ref, sha256 }) => ({ path: ref, sha256 }))],
    };
    const verifiedPatch = { ship_candidate: verifiedCandidate, coding_pathway_verification };
    mockSaved(row(savedStage));
    await request(app).patch(endpoint).send({ result: verifiedPatch }).expect(200);
    expect(mockQuery.mock.calls.find(([sql]) => sql.includes('UPDATE tasks SET'))[1]).toContain(JSON.stringify(verifiedPatch));

    mockQuery.mockResolvedValueOnce({ rows: [row({ ...savedStage, ...verifiedPatch })] })
      .mockResolvedValueOnce({ rows: [{ status: 'completed' }] });
    const terminal = await request(app).patch(endpoint).send({ status: 'completed' }).expect(200);
    expect(terminal.body.status).toBe('completed');
  });

  it('允许换头后登记新的阶段快照，旧完整凭证不能用于新候选结单', async () => {
    const id = 'task-rebased-stage';
    const original = codingStageReceipt(id);
    const { stage, pending_criteria, ...verification } = original.coding_pathway_stage_verification;
    verification.verdict = 'pass';
    verification.evidence = original.coding_pathway_selection.acceptance.map(criterion => ({
      ...verification.evidence[0], criterion,
    }));
    const result = { ...original, coding_pathway_verification: verification };
    const head_sha = 'c'.repeat(40);
    const patch = {
      ship_candidate: { ...original.ship_candidate, head_sha },
      coding_pathway_stage_verification: { ...original.coding_pathway_stage_verification, head_sha },
    };
    const row = { id, status: 'in_progress', task_type: 'dev', result, claimed_by: original.ship_candidate.actor };
    const endpoint = '/api/brain/tasks/' + id;

    mockQuery.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [row] });
    await request(app).patch(endpoint).send({ result: patch }).expect(200);
    mockQuery.mockResolvedValueOnce({ rows: [{ ...row, result: { ...result, ...patch } }] });
    const response = await request(app).patch(endpoint).send({ status: 'completed' }).expect(422);
    expect(response.body.code).toBe('CODING_PATHWAY_VERIFICATION_REQUIRED');
  });

  it.each(['新阶段', '新阶段与新完整凭证'])('PATCH 成功结单不能同时更换已验收候选（%s）', async scenario => {
    const id = 'task-terminal-candidate-swap';
    const result = codingStageReceipt(id);
    const { stage, pending_criteria, ...proof } = result.coding_pathway_stage_verification;
    proof.verdict = 'pass';
    proof.evidence = result.coding_pathway_selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion }));
    result.coding_pathway_verification = proof;
    const head_sha = 'c'.repeat(40);
    const patch = {
      ship_candidate: { ...result.ship_candidate, head_sha },
      coding_pathway_stage_verification: { ...result.coding_pathway_stage_verification, head_sha },
    };
    if (scenario === '新阶段与新完整凭证') patch.coding_pathway_verification = { ...proof, head_sha };
    mockQuery.mockResolvedValueOnce({ rows: [{ id, status: 'in_progress', task_type: 'dev', result }] })
      .mockResolvedValueOnce({ rows: [{ status: 'completed' }] });
    const response = await request(app).patch('/api/brain/tasks/' + id)
      .send({ status: 'completed', result: patch }).expect(422);
    expect(response.body.code).toBe('CODING_PATHWAY_COMPLETION_RESULT_IMMUTABLE');
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('UPDATE tasks SET'))).toBe(false);
  });

  it.each(['空子集首次登记', '原阶段可幂等重写', '同候选阶段不可改写', '同候选阶段拒绝无增量改变', '凭证执行者须等于认领者'])('%s', async scenario => {
    const id = 'task-stage-lifecycle';
    const result = codingStageReceipt(id);
    const { coding_pathway_selection, coding_pathway_stage_verification: proof, ship_candidate } = result;
    const stage = { ...proof };
    const isEmpty = scenario === '空子集首次登记';
    const changed = scenario === '同候选阶段不可改写';
    const noNewEvidence = scenario === '同候选阶段拒绝无增量改变';
    const wrongClaim = scenario === '凭证执行者须等于认领者';
    if (isEmpty || changed) {
      stage.evidence = [];
      stage.pending_criteria = coding_pathway_selection.acceptance;
    }
    if (noNewEvidence) stage.unverified_field = '无验收增量';
    const row = {
      id, status: 'in_progress', task_type: 'dev',
      result: isEmpty || wrongClaim ? { coding_pathway_selection } : result,
      claimed_by: wrongClaim ? 'another:actor' : ship_candidate.actor,
    };
    mockQuery.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [row] });
    await request(app).patch('/api/brain/tasks/' + id)
      .send({ result: { coding_pathway_stage_verification: stage, ship_candidate } })
      .expect(changed || noNewEvidence || wrongClaim ? 422 : 200);
  });

  it.each([0, 1])('同候选从 %i 条阶段证据增记一条，保持已有证据和顺序', async existingCount => {
    const id = 'task-extend-stage';
    const result = codingStageReceipt(id);
    const { ship_candidate, coding_pathway_stage_verification: proof, coding_pathway_selection: selection } = result;
    const [previousEvidence] = proof.evidence;
    const newEvidence = {
      criterion: selection.acceptance[1], ref: '/fixture/image.json', sha256: 'c'.repeat(64),
    };
    const evidence = existingCount ? [previousEvidence, newEvidence] : [previousEvidence];
    const recorded = {
      ...result, coding_pathway_stage_verification: {
        ...proof, evidence: proof.evidence.slice(0, existingCount), pending_criteria: selection.acceptance.slice(existingCount),
      },
    };
    const patch = {
      ship_candidate: { ...ship_candidate, evidence: evidence.map(({ ref, sha256 }) => ({ path: ref, sha256 })) },
      coding_pathway_stage_verification: { ...proof, evidence, pending_criteria: selection.acceptance.slice(evidence.length) },
    };
    mockQuery.mockResolvedValueOnce({ rows: [{ id, status: 'in_progress', task_type: 'dev', result: recorded }] })
      .mockResolvedValueOnce({ rows: [{ status: 'in_progress' }] });
    await request(app).patch('/api/brain/tasks/' + id).send({ result: patch }).expect(200);
    expect(mockQuery.mock.calls.find(([sql]) => sql.includes('UPDATE tasks SET'))[1]).toContain(JSON.stringify(patch));
  });

  it('同候选阶段拒绝更换已经登记的产物散列', async () => {
    const id = 'task-rewrite-stage-artifact';
    const result = codingStageReceipt(id);
    const { ship_candidate, coding_pathway_stage_verification: proof } = result;
    const sha256 = 'c'.repeat(64);
    const patch = {
      ship_candidate: { ...ship_candidate, evidence: [{ ...ship_candidate.evidence[0], sha256 }] },
      coding_pathway_stage_verification: { ...proof, evidence: [{ ...proof.evidence[0], sha256 }] },
    };
    mockQuery.mockResolvedValueOnce({ rows: [{ id, status: 'in_progress', task_type: 'dev', result }] });
    const response = await request(app).patch('/api/brain/tasks/' + id).send({ result: patch }).expect(422);
    expect(response.body.code).toBe('CODING_PATHWAY_STAGE_VERIFICATION_INVALID');
  });

  it.each(['缺项', '重复', '逆序', '未知项'])('PATCH 拒绝已保存但不完整的 DoD（%s）', async reason => {
    const id = 'task-invalid-full';
    const result = codingReceipt(id);
    result.coding_pathway_selection.acceptance.push('第二验收项');
    const { evidence } = result.coding_pathway_verification;
    if (reason === '重复') evidence.push(evidence[0]);
    if (reason === '逆序') evidence.unshift({ ...evidence[0], criterion: '第二验收项' });
    if (reason === '未知项') evidence.push({ ...evidence[0], criterion: '未知项' });
    mockQuery.mockResolvedValueOnce({ rows: [{ id, status: 'in_progress', task_type: 'dev', result }] })
      .mockResolvedValueOnce({ rows: [{ status: 'completed' }] });
    const response = await request(app).patch('/api/brain/tasks/' + id).send({ status: 'completed' }).expect(422);
    expect(response.body.code).toBe('CODING_PATHWAY_VERIFICATION_REQUIRED');
  });

  it('回归哨兵: completed→completed 幂等补写 result → 200（不触发硬闸）', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'task-idm-1', status: 'completed',
          task_type: 'dev', review_required_raw: 'true', review_status: 'pending',
          pr_url: 'https://github.com/org/repo/pull/99', pr_merged_at: null,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ status: 'completed', updated_at: 'x' }] });

    const res = await request(app)
      .patch('/api/brain/tasks/task-idm-1')
      .send({ status: 'completed', result: { pr_url: 'https://github.com/org/repo/pull/99' } });

    expect(res.status).toBe(200);
  });
});
