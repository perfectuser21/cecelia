import { describe, expect, it, vi } from 'vitest';
import { toonflowPreparationMutationError } from '../toonflow-preparation.js';
import { evaluateToonflowShippingPolicy } from '../central-toonflow-shipping-policy.js';

const cutover = '2026-12-05T08:00:00.000Z';
const env = { CECELIA_TOONFLOW_SHIPPING_PROOF_FROM: cutover };
const repo = 'perfectuser21/zenithjoy-toonflow';
const taskId = 'abc27147-f040-4a00-b20b-2f7c42fef535';
const runId = '511b5682-d842-4dbf-b5cc-628a45e56b54';
const branch = 'cp-policy-fixture';
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const expected = { runId, branch, candidate: { repo, pr: 16, base, head, url: `https://github.com/${repo}/pull/16` } };
const task = { id: taskId, status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
  claimed_by: 'fixture-coder', payload: { repo: 'zenithjoy-toonflow', base_repo: repo, branch, base_sha: base,
    base_ref: 'refs/heads/master', map_scope: ['toonflow_managed_coding'], current_run_id: runId },
  result: { coding_pathway_prep_prd: { schema_version: 1, task_id: taskId, run_id: runId, actor: 'fixture-coder',
    prd: '补充贡献指南，并验证现有开发路径仍可用。', next_steps: [] },
  ship_candidate: { task_id: taskId, repo, pr_number: 16, pr_url: expected.candidate.url,
    head_sha: head, actor: 'fixture-coder' } } };
const receipt = { schema_version: 'fleet-coding-shipping/v1', status: 'requested',
  task_id: taskId, run_id: runId, repo, branch, pr: 16, base, head };

function fixture({ epochs = ['2026-12-05T07:00:00.000Z', '2026-12-05T07:59:59.999Z'], result = receipt } = {}) {
  const query = vi.fn(async (_sql, [, , threshold]) => ({
    rows: epochs ? [{ mode: epochs[0] < threshold ? 'legacy' : 'explicit', active_run: true }] : [],
  }));
  const inspectShipping = vi.fn(async () => result);
  return { db: { query }, task, expected, env, inspectShipping };
}

describe('Toonflow 原运行的显式合并许可', () => {
  it('无下一棒时只凭原运行签名放行，缺签名不放行', async () => {
    const f = fixture({ epochs: [cutover] });
    f.task = { ...task, result: { ship_candidate: task.result.ship_candidate } };
    expect(await evaluateToonflowShippingPolicy(f)).toEqual({ mode: 'explicit', receipt });
    f.inspectShipping.mockResolvedValueOnce(null);
    expect(await evaluateToonflowShippingPolicy(f)).toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' });
  });

  it('明确授权的链接复核只登记绑定当前执行者的下一棒', async () => {
    const f = fixture({ epochs: [cutover] });
    const active = { ...task, description: '请登记下一棒，核对贡献指南链接。', result: { ship_candidate: task.result.ship_candidate } };
    const step = { kind: 'dispatch_headless', title: '复核', detail: '检查链接', link_review: { labels: ['验证'] } };
    const plan = { schema_version: 1, task_id: taskId, actor: active.claimed_by, run_id: runId, next_steps: [step] };
    const patch = { toonflow_follow_up: plan };
    expect(toonflowPreparationMutationError(active, patch)).toBeNull();
    for (const change of [{ task_id: runId }, { run_id: taskId }, { actor: '其他人' }, { next_steps: [] },
      { next_steps: [{ ...step, link_review: { labels: [] } }] }]) {
      expect(toonflowPreparationMutationError(active, { toonflow_follow_up: { ...plan, ...change } })).toBeTruthy();
    }
    expect(toonflowPreparationMutationError({ ...active, description: '不要登记下一棒。' }, patch)).toBeTruthy();
    expect(toonflowPreparationMutationError(active, patch, 'completed')).toBeTruthy();
    expect(toonflowPreparationMutationError(task, patch)).toBeTruthy();
    const registered = { ...active, result: { ...active.result, ...patch } };
    expect(toonflowPreparationMutationError(registered, { toonflow_follow_up: null })).toBeTruthy();
    expect(await evaluateToonflowShippingPolicy({ ...f, task: registered })).toEqual({ mode: 'explicit', receipt });
  });

  it('原运行签名不能代替明确要求的下一棒', async () => {
    const f = fixture({ epochs: [cutover, cutover] });
    const { coding_pathway_prep_prd, ...result } = task.result;
    const original = { ...task, result, description: '补充贡献指南。请确认「合并后的导航可用。」结单时请自动登记下一棒，负责核对合并后贡献指南链接是否都能打开。' };
    expect(await evaluateToonflowShippingPolicy({ ...f, task: original }))
      .toEqual({ mode: 'held', code: 'TOONFLOW_PREPARATION_REQUIRED' });
    expect(f.inspectShipping).not.toHaveBeenCalled();
    expect(await evaluateToonflowShippingPolicy({ ...f, task: { ...original, result: task.result } }))
      .toEqual({ mode: 'held', code: 'TOONFLOW_PREPARATION_REQUIRED' });
    expect(f.inspectShipping).not.toHaveBeenCalled();
  });

  it('仅认领者当前运行可以首次登记，恢复读回冻结计划', async () => {
    const { coding_pathway_prep_prd: plan, ...result } = task.result;
    const active = { ...task, result };
    const patch = changes => ({ coding_pathway_prep_prd: { ...plan, ...changes } });
    expect(toonflowPreparationMutationError(active, patch({}))).toBeNull();
    for (const change of [{ actor: 'elsewhere' }, { run_id: taskId }, { task_id: runId },
      { next_steps: [{ kind: 'dispatch_headless', title: '未授权派发', detail: '未授权内容' }] }]) {
      expect(toonflowPreparationMutationError(active, patch(change))).toMatchObject({ code: 'TOONFLOW_PREPARATION_INVALID' });
    }
    expect(toonflowPreparationMutationError(task, patch({ prd: '改写冻结计划' })))
      .toMatchObject({ code: 'TOONFLOW_PREPARATION_IMMUTABLE' });
    const f = fixture({ epochs: [cutover, cutover] });
    expect(await evaluateToonflowShippingPolicy({ ...f, task: { ...task, result: { ...result, ...patch({ run_id: taskId }) } } }))
      .toEqual({ mode: 'explicit', receipt });
  });

  it.each([
    '更新贡献指南。结单时不需要登记下一棒。',
    '更新贡献指南。不要在完成后创建后续任务。',
    '更新贡献指南。无需在结单时登记下一棒。',
    '更新贡献指南。不要在\n完成后创建后续任务。',
    'Update the contributor guide. Do not create a follow-up task after merging.',
  ])('否定后续任务的要求不会被当作下一棒授权：%s', description => {
    const active = { ...task, result: {}, description };
    const plan = task.result.coding_pathway_prep_prd;
    expect(toonflowPreparationMutationError(active, { coding_pathway_prep_prd: plan })).toBeNull();
    expect(toonflowPreparationMutationError(active, { coding_pathway_prep_prd: { ...plan,
      next_steps: [{ kind: 'dispatch_headless', title: '未授权派发', detail: '未授权内容' }],
    } })).toMatchObject({ code: 'TOONFLOW_PREPARATION_INVALID' });
  });

  it('全量截点启用后，较早创建且换过运行的普通任务仍沿旧策略', async () => {
    const f = fixture({ result: null });
    f.db.query.mockResolvedValueOnce({ rows: [{ mode: 'legacy', active_run: false }] });
    expect(await evaluateToonflowShippingPolicy({ ...f, env: { ...env,
      CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: 'coding-intent:' + 'f'.repeat(64) } })).toEqual({ mode: 'legacy' });
    expect(f.inspectShipping).not.toHaveBeenCalled();
  });

  it('默认关闭新要求，已验证的旧路径不依赖 Worker 新接口', async () => {
    const f = fixture({ result: null });
    expect(await evaluateToonflowShippingPolicy({ ...f, env: {} })).toEqual({ mode: 'legacy' });
    expect(f.db.query).not.toHaveBeenCalled();
    expect(f.inspectShipping).not.toHaveBeenCalled();
  });

  it('试点只对 Brain 持久化来源匹配的实单强制同运行签名', async () => {
    const pilot = 'coding-intent:' + 'e'.repeat(64);
    const f = fixture({ result: null });
    f.env = { CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: pilot };
    f.db.query.mockResolvedValueOnce({ rows: [{ mode: 'legacy', active_run: false }] });
    expect(await evaluateToonflowShippingPolicy({ ...f, task: { ...task, source_id: pilot } })).toEqual({ mode: 'legacy' });
    expect(f.inspectShipping).not.toHaveBeenCalled();

    f.db.query.mockResolvedValueOnce({ rows: [{ mode: 'explicit', active_run: true }] });
    expect(await evaluateToonflowShippingPolicy(f)).toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' });

    f.db.query.mockResolvedValueOnce({ rows: [{ mode: 'explicit', active_run: true }] });
    f.inspectShipping.mockResolvedValueOnce(receipt);
    expect(await evaluateToonflowShippingPolicy(f)).toEqual({ mode: 'explicit', receipt });
  });

  it('试点切换拒绝无效配置与缺失的真任务', async () => {
    const pilot = 'coding-intent:' + 'e'.repeat(64);
    const f = fixture({ result: null });
    for (const env of [{ CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: 'invalid' },
      { ...f.env, CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: 'invalid' }]) {
      expect(await evaluateToonflowShippingPolicy({ ...f, env })).toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_POLICY_INVALID' });
    }
    f.db.query.mockResolvedValueOnce({ rows: [] });
    expect(await evaluateToonflowShippingPolicy({ ...f, env: { CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: pilot } }))
      .toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' });
    expect(f.inspectShipping).not.toHaveBeenCalled();
  });

  it('既有任务早于保护启用时间时保留旧路径', async () => {
    const f = fixture({ result: null });
    expect(await evaluateToonflowShippingPolicy(f)).toEqual({ mode: 'legacy' });
    expect(f.db.query).toHaveBeenCalledWith(expect.stringContaining('FROM task_runs'), [taskId, runId, cutover, null]);
    const [sql] = f.db.query.mock.calls[0];
    for (const field of ['t.created_at', 'r.started_at', "r.status = 'running'", 'r.ended_at IS NULL', 'r.task_id = t.id']) {
      expect(sql).toContain(field);
    }
    expect(f.inspectShipping).not.toHaveBeenCalled();
  });

  it.each([
    ['新任务', [cutover, '2026-12-05T08:00:00.001Z']],
  ])('%s 无可信请求时停住，公开字段不能降级', async (_label, epochs) => {
    const f = fixture({ epochs, result: null });
    const altered = { ...task, created_at: '2026-12-01T00:00:00Z',
      payload: { ...task.payload, shipping_policy: 'legacy', run_triggered_at: '2026-12-01T00:00:00Z' },
      result: { ...task.result, coding_pathway_shipping_request: receipt, shipping_policy: 'legacy' } };
    expect(await evaluateToonflowShippingPolicy({ ...f, task: altered })).toMatchObject({ mode: 'held' });
    expect(f.inspectShipping).toHaveBeenCalledTimes(1);
  });

  it('可信原任务实时证明匹配 PR、运行、分支、HEAD 和 base 才通过', async () => {
    const f = fixture({ epochs: [cutover, cutover] });
    expect(await evaluateToonflowShippingPolicy(f)).toEqual({ mode: 'explicit', receipt });
    expect(f.inspectShipping).toHaveBeenCalledWith({ pool: f.db, task });
  });

  it.each([
    ['错任务', { task_id: 'elsewhere' }], ['旧运行', { run_id: 'elsewhere' }], ['错分支', { branch: 'cp-other' }],
    ['错 PR', { pr: 42 }], ['错仓', { repo: 'elsewhere/repo' }], ['换头', { head: 'c'.repeat(40) }],
    ['错基线', { base: 'd'.repeat(40) }], ['错误证明类型', { schema_version: 'fleet-coding-qa-inspect/v1' }],
    ['未知签发状态', { status: 'pending' }],
  ])('%s 的证明被拒绝', async (_label, wrong) => {
    const f = fixture({ epochs: [cutover, cutover], result: { ...receipt, ...wrong } });
    expect(await evaluateToonflowShippingPolicy(f)).toMatchObject({ mode: 'held' });
  });

  it('Worker 认证异常或 DB 不可用时关闭', async () => {
    const f = fixture({ epochs: [cutover, cutover] });
    f.inspectShipping.mockRejectedValueOnce(Error('coding_worker_receipt_unconfirmed'));
    expect(await evaluateToonflowShippingPolicy(f)).toMatchObject({ mode: 'held' });
    f.db.query.mockRejectedValueOnce(Error('db unavailable'));
    expect(await evaluateToonflowShippingPolicy(f)).toMatchObject({ mode: 'held' });
    expect(f.inspectShipping).toHaveBeenCalledTimes(1);
  });

  it('缺少实际原运行或启用值无效时拒绝', async () => {
    const f = fixture({ epochs: null });
    expect(await evaluateToonflowShippingPolicy(f)).toMatchObject({ mode: 'held' });
    for (const value of ['', 'yesterday', '2026-02-30T08:00:00.000Z', '2026-12-05T16:00:00+08:00']) {
      const bad = fixture();
      expect(await evaluateToonflowShippingPolicy({ ...bad, env: { CECELIA_TOONFLOW_SHIPPING_PROOF_FROM: value } }))
        .toMatchObject({ mode: 'held' });
      expect(bad.db.query).not.toHaveBeenCalled();
    }
    expect(f.inspectShipping).not.toHaveBeenCalled();
  });
});
