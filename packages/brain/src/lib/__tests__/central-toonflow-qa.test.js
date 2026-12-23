import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { codingPathwayCompletionError, codingPathwayMutationError } from '../coding-pathway-completion.js';
import { verifyTaskCompletionPr } from '../task-completion-pr.js';
import { buildTerminalUpdate } from '../task-terminal.js';
import { createCentralToonflowDeliveryJob, verifyToonflowNativeRegression } from '../central-toonflow-qa.js';
import { repo, head, base, pr, mergeSha, mergeTree, branch, taskId, runId, otherId, url, github, setup, recordReview, closePull, recordPostQa } from './toonflow-delivery-fixture.js';

describe('Toonflow 原生 P-Stack 候选', () => {
  function shipping() {
    const f = setup();
    const result = f.task.result;
    delete result.coding_pathway_stage_verification;
    result.coding_pathway_selection.acceptance = ['原用例通过'];
    const sha256 = 'a'.repeat(64);
    Object.assign(result.ship_candidate, {
      current_run_id: runId, facts: ['原用例通过'], recorded_at: '2026-12-05T00:00:00Z',
      evidence: [{ path: '/fixture/independent.json', sha256, command: 'node --test', result: 'PASS',
        verifier: 'codex:reviewer', head_sha: head }],
      dod_evidence: { 原用例通过: sha256 },
    });
    return f;
  }

  it('只用原候选独立报告与 DoD 通过原生 CI 后精确合并', async () => {
    const f = shipping();
    expect(await f.run(f.pool)).toMatchObject({ merged: 1 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request)).toEqual([
      [f.paths.merge, { method: 'PUT', body: { sha: head, merge_method: 'squash' } }],
    ]);
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.mergeCommit);
    expect(f.task.status).toBe('in_progress');
    expect(codingPathwayCompletionError(f.task, 'completed')).not.toBeNull();
    const readPr = async () => ({ url, state: 'MERGED', mergedAt: f.pull.merged_at,
      mergeCommit: { oid: f.pull.merge_commit_sha }, baseRefName: 'master', headRefName: branch,
      isCrossRepository: false, headRefOid: head });
    const ship_terminal = { schema_version: 1, task_id: taskId, repo, actor: f.task.claimed_by,
      pr_number: pr, pr_url: url, head_sha: head, merge_sha: mergeSha, pr_state: 'MERGED', pending_criteria: [] };
    expect(codingPathwayCompletionError(f.task, 'completed', {terminal:ship_terminal})).toBeNull();
    const check = () => verifyTaskCompletionPr(f.task, { result: { ship_terminal } },
      { readPr, verifyDelivery: f.options.verifyDelivery });
    await expect(check())
      .resolves.toMatchObject({ url, headSha: head });
    ship_terminal.merge_sha = head;
    await expect(check()).rejects.toMatchObject({ code: 'PR_MERGE_UNVERIFIED' });
  });

  it.each([
    ['自验', c => { c.evidence[0].verifier = c.actor; }],
    ['失败', c => { c.evidence[0].result = 'FAIL'; }],
    ['旧版本报告', c => { c.evidence[0].head_sha = base; }],
    ['原运行变更', c => { c.current_run_id = otherId; }],
    ['缺少验收', c => { c.dod_evidence = {}; }],
    ['原生 CI 失败', (_, f) => { f.native.conclusion = 'failure'; }],
    ['历史拒绝', (_, f) => { f.task.result.coding_pathway_qa_failure = { head }; }],
  ])('%s 不提交合并请求', async (_reason, change) => {
    const f = shipping();
    change(f.task.result.ship_candidate, f);
    expect(await f.run(f.pool)).toMatchObject({ merged: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request)).toEqual([]);
  });
});

describe('中央 Toonflow 后置独立验证后的终态', () => {
  it('没有活跃 Watchdog 也能从 MERGED_PENDING 推进到 completed，且只传一棒', async () => {
    const f = setup();
    recordPostQa(f);
    expect(f.task.status).toBe('in_progress');
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    expect(f.task.result.ship_terminal).toMatchObject({ merge_sha: mergeSha, pending_criteria: [] });
    expect(f.task.result.handoff).toMatchObject({ task_id: taskId, verdict: 'PASS', artifacts: { pr_urls: [url] } });
    await f.run(f.pool);
    expect(f.dispatchQa).not.toHaveBeenCalled();
    expect(f.afterCompletion).toHaveBeenCalledTimes(1);
  });

  it('保留已记录的原下一棒和交接语义，接棒确认后才移出重放范围', async () => {
    const f = setup();
    recordPostQa(f);
    const previous = { schema_version: 1, task_id: taskId, title: '保留的原交接', verdict: 'PASS',
      created_at: '2026-12-04T12:00:00Z', session_id: 'original-owner',
      done: ['候选阶段已核验'], not_done: ['后续发布由下一棒处理'],
      next_steps: [
        { kind: 'dispatch_headless', title: '验证发布配置', task_type: 'data', detail: '依据真实回执' },
        { kind: 'decision', title: '确认发布时窗', detail: '保留原决定' },
      ], artifacts: { branch: 'cp-original', pr_urls: ['https://github.com/perfectuser21/cecelia/pull/10'] } };
    f.task.result.handoff = structuredClone(previous);
    await f.run(f.pool);
    expect(f.task.result.handoff).toMatchObject({ ...previous, done: expect.arrayContaining(previous.done),
      artifacts: { ...previous.artifacts, pr_urls: [...previous.artifacts.pr_urls, url] } });
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    expect(f.afterCompletion).not.toHaveBeenCalled();
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('delivered');
    expect(f.afterCompletion).toHaveBeenCalledTimes(1);
  });

  it('合并后沿用冻结的下一棒，读回子任务前保持待交接', async () => {
    const f = setup();
    recordPostQa(f);
    f.task.description = '补充贡献指南。结单时请自动登记下一棒，负责核对贡献指南链接。';
    const nextSteps = [{ kind: 'dispatch_headless', title: '核对贡献指南链接', detail: '核对合并后的链接并输出报告' }];
    f.task.result.coding_pathway_prep_prd = {
      schema_version: 1, task_id: f.task.id, actor: f.task.claimed_by,
      run_id: f.task.payload.current_run_id, prd: '补充贡献指南，保留现有路径并验收链接。', next_steps: nextSteps,
    };
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    expect(f.task.result.handoff.next_steps).toEqual(nextSteps);
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('pending');
    f.control.relayChildren = [{ source_id: `handoff:${taskId}:0` }];
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('delivered');
    await f.run(f.pool);
    expect(f.afterCompletion).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['#验证你的改动', 'completed_no_pr', 'passed'],
    ['#不存在的章节', 'failed', 'failed'],
    ['./DELETED.md#验证你的改动', 'failed', 'failed'],
    ['https://external.invalid/#验证你的改动', 'failed', 'failed'],
    ['#测试', 'failed', 'failed', '<!--\n## 测试\n-->'],
    ['#测试', 'completed_no_pr', 'passed', '## [测试](README.md)'],
  ])('合并后复核子任务走固定 GitHub 核验并保存 %s 的报告', async (target, status, linkStatus, heading = '## 验证你的改动') => {
    const f = setup();
    recordPostQa(f);
    f.task.description = '补充贡献指南。结单时请自动登记下一棒，负责核对贡献指南链接。';
    const nextSteps = [{ kind: 'dispatch_headless', title: '核对贡献指南链接', detail: '核对合并后的链接并输出报告',
      link_review: { labels: ['验证你的改动'] } }];
    f.task.result.coding_pathway_prep_prd = {
      schema_version: 1, task_id: f.task.id, actor: f.task.claimed_by,
      run_id: f.task.payload.current_run_id, prd: '补充贡献指南，保留现有路径并验收链接。', next_steps: nextSteps,
    };
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    expect(f.task.result.handoff.next_steps).toEqual(nextSteps);

    f.control.relayChildren = [{ source_id: `handoff:${taskId}:0`, id: otherId, status: 'blocked',
      task_type: 'data', blocked_reason: 'toonflow_link_review_pending' }];
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('pending');
    expect(f.control.relayChildren[0].status).toBe('blocked');

    const path = `repos/${repo}/contents/CONTRIBUTING.md?ref=${mergeSha}`;
    const githubRequest = f.readGitHub.getMockImplementation();
    const body = Buffer.from(`[验证你的改动](${target})\n\n${heading}\n开发检查。`);
    const sha = createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
    f.readGitHub.mockImplementation((requested, options) => {
      if (requested === `repos/${repo}/git/trees/${mergeTree}`) return {
        sha: mergeTree, truncated: false, tree: [{ path: 'CONTRIBUTING.md', type: 'blob', mode: '100644', sha }],
      };
      if (requested === path) return { type: 'file', path: 'CONTRIBUTING.md', encoding: 'base64',
        sha, size: body.length, content: body.toString('base64') };
      return githubRequest(requested, options);
    });
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('delivered');
    expect(f.control.relayChildren[0]).toMatchObject({ status, result: { actor: 'brain-toonflow-link-review', link_review: {
      merge_sha: mergeSha, merge_tree: mergeTree, source_blob: sha,
      checks: [{ label: '验证你的改动', status: linkStatus }],
    } } });
    await f.run(f.pool);
    expect(f.afterCompletion).toHaveBeenCalledTimes(2);
  });

  it('普通结单和改写交接不会越过待接棒收口', async () => {
    const f = setup();
    recordPostQa(f);
    expect(codingPathwayCompletionError(f.task, 'completed')).toMatchObject({
      code: 'TOONFLOW_POST_MERGE_COMPLETION_RESERVED',
    });
    expect(() => buildTerminalUpdate(taskId, 'completed', {
      codingMergeProof: { prUrl: url, headSha: head }, durablePostMerge: true,
    })).toThrow('toonflow_post_merge_relay_required');
    await f.run(f.pool);
    expect(codingPathwayMutationError(f.task, { handoff: { ...f.task.result.handoff, next_steps: ['改交接'] } }))
      .toMatchObject({ code: 'TOONFLOW_POST_MERGE_RELAY_PENDING' });
  });

  it('中央进程中断重启后重放，部分失败保留原棒，全部确认后停止', async () => {
    const f = setup();
    recordPostQa(f);
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    const nextWorker = createCentralToonflowDeliveryJob(f.options);
    f.afterCompletion.mockRejectedValueOnce(new Error('接棒进程中断'))
      .mockResolvedValueOnce({ relayed: true, relay: { skipped: [{ kind: 'dispatch_headless', error: 'database unavailable' }] } });
    await nextWorker(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    await nextWorker(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    await nextWorker(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('delivered');
    await nextWorker(f.pool);
    expect(f.afterCompletion).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['已换头', f => { f.task.result.ship_candidate.head_sha = base; }],
    ['已换原运行', f => { f.task.payload.current_run_id = otherId; }],
    ['交接被改写', f => { f.task.result.handoff.next_steps.push({ kind: 'dispatch_headless', title: '错误下一棒' }); }],
    ['其他进程持有原单锁', f => { f.control.relayLockDenied = true; }],
  ])('%s 时不能重放接棒', async (_reason, mutate) => {
    const f = setup();
    recordPostQa(f);
    await f.run(f.pool);
    mutate(f);
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    expect(f.afterCompletion).not.toHaveBeenCalled();
  });

  it.each([
    ['评审损坏', f => { f.task.result.toonflow_post_merge_verification.pre_merge_run_id = 'wrong'; }],
    ['写回证据与评审不符', f => { f.task.result.coding_pathway_verification.evidence[1].sha256 = 'b'.repeat(64); }],
    ['实际合并树变化', f => { f.commit.tree.sha = head; }],
    ['目标分支无合并提交', f => { f.readDelivery.mockResolvedValueOnce([{ bucket: 'pass' }]).mockResolvedValueOnce({ status: 'diverged', ancestor: base }); }],
    ['合并后必需检查失败', f => { f.readDelivery.mockResolvedValueOnce([{ bucket: 'fail' }]); }],
    ['旧基线', f => { f.pull.base.sha = head; }],
    ['CAS 竞争', f => { f.control.terminalRace = true; }],
  ])('出现%s 保留原任务且不传棒', async (_reason, mutate) => {
    const f = setup();
    recordPostQa(f);
    mutate(f);
    await f.run(f.pool);
    expect(f.task.status).toBe('in_progress');
    expect(f.afterCompletion).not.toHaveBeenCalled();
  });
});

describe('中央 Toonflow 合并后 QA', () => {
  it.each([true, false])('真实 squash 后只记录终态，已有合并事实=%s', async recorded => {
    const f = setup();
    closePull(f, recorded);
    expect(await f.run(f.pool)).toMatchObject({ observed: 1 });
    expect(f.task.result.ship_terminal).toMatchObject({ pr_state: 'MERGED', merge_sha: mergeSha });
    expect(f.task.status).toBe('in_progress');
    expect(f.dispatchQa).not.toHaveBeenCalled();
    expect(f.readGitHub.mock.calls.filter(([, request]) => request)).toHaveLength(0);
  });

  it.each([
    ['未合并', f => { f.pull.merged = false; }],
    ['GitHub 基线变化', f => { f.pull.base.sha = head; }],
    ['GitHub 候选变化', f => { f.pull.head.sha = base; }],
    ['错误的 squash 树', f => { f.commit.tree.sha = 'broken'; }],
    ['原任务已结单', f => { f.task.status = 'completed'; }],
    ['已有后置评审', f => { f.task.result.toonflow_post_merge_verification = { committed: true }; }],
    ['缺少评审', f => { delete f.task.result.independent_e2e; }],
    ['无受保护源授权', f => { f.task.payload.map_scope = ['toonflow_bootstrap']; }],
    ['合并记录与前置 DoD 不一致', f => { f.task.result.ship_terminal.pending_criteria = []; }],
  ])('拒绝%s', async (_reason, mutate) => {
    const f = setup();
    closePull(f);
    mutate(f);
    expect(await f.run(f.pool)).toMatchObject({ merged: 0 });
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it('原运行已退出且看护未记录终态时，已合并事实仍可触发后置验收', async () => {
    const f = setup();
    closePull(f, false);
    const verifyShipping = vi.fn(async () => ({ mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' }));
    const run = createCentralToonflowDeliveryJob({ ...f.options, verifyShipping });
    expect(await run(f.pool)).toMatchObject({ observed: 1 });
    expect(verifyShipping).toHaveBeenCalledTimes(1);
    expect(f.readGitHub.mock.calls.every(([, request]) => request?.method == null)).toBe(true);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it('缺少独立证据时既不派发也不发起合并', async () => {
    const f = setup();
    expect(await f.run(f.pool)).toMatchObject({ merged: 0 });
    expect(f.dispatchQa).not.toHaveBeenCalled();
    expect(f.readGitHub).not.toHaveBeenCalled();
  });

  it('没有候选、隔离运行时不接触 GitHub 或 Worker', async () => {
    const f = setup();
    f.control.listed = [];
    expect(await f.run(f.pool)).toMatchObject({ evaluated: 0, started: 0 });
    await createCentralToonflowDeliveryJob({ ...f.options, env: { NODE_ENV: 'test' } })(f.pool);
    expect(f.pool.query).toHaveBeenCalledTimes(1);
    expect(f.readGitHub).not.toHaveBeenCalled();
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each([
    ['不同 PR', f => { f.native.pull_requests[0].number++; }],
    ['旧基线原生 CI', f => { f.native.pull_requests[0].base.sha = head; }],
    ['失败', f => { f.native.conclusion = 'failure'; }],
    ['错误 Actions App', f => { f.check.app.id = 999; }],
    ['CI run URL 错仓', f => { f.native.html_url = 'https://github.com/another/repo/actions/runs/123'; }],
    ['check URL 错仓', f => { f.check.details_url = 'https://github.com/another/repo/actions/runs/123/job/456'; }],
    ['工作流内容改变', f => { f.files.head.sha = 'b'.repeat(40); }],
    ['工作流 URL 错基线', f => { f.files.base.html_url = f.files.head.html_url; }],
    ['额外冲突的官方 PR', f => { f.native.pull_requests.push({ number: pr + 1 }); }],
    ['格式异常的官方 PR 列表', f => { f.native.pull_requests = null; }],
    ['Actions check 的官方 PR 冲突', f => { f.check.pull_requests = [{ number: pr + 1 }]; }],
    ['错 HEAD job', f => { f.job.head_sha = base; }],
    ['同 HEAD 资格非唯一', f => { f.control.current = [f.task, { ...f.task, id: otherId }]; }],
    ['错误路由', f => { f.verifyRoute.mockRejectedValue(new Error('stale route')); }],
    ['GitHub 不可确认', f => { f.readGitHub.mockRejectedValue(new Error('unavailable')); }],
    ['产品配置单', f => { f.task.task_type = 'dev'; }],
  ])('%s 禁止合并', async (_label, change) => {
    const f = setup();
    recordReview(f.task);
    change(f);
    expect(await f.run(f.pool)).toMatchObject({ merged: 0 });
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each([{ label: '缺字段', links: undefined }, { label: '空数组', links: [] }])(
    '官方 workflow run PR 列表 $label 时用唯一同仓当前 PR 补证', async ({ links }) => {
    const f = setup();
    recordReview(f.task);
    f.native.pull_requests = links;
    expect(await f.run(f.pool)).toMatchObject({ merged: 1, unavailable: 0 });
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.pulls);
  });

  it.each(['多 PR', '基线不符', '来源不符'])('缺列表且 %s 时拒绝补证', async reason => {
    const f = setup();
    recordReview(f.task);
    delete f.native.pull_requests;
    if (reason === '多 PR') f.listed.push({ ...f.pull, number: pr + 1 });
    f.listed[0] = structuredClone(f.pull);
    if (reason === '基线不符') f.listed[0].base.sha = head;
    if (reason === '来源不符') f.listed[0].head.repo.full_name = 'other/repo';
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 0 });
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.pulls);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it('明确交付策略阻塞时，独立评审通过仍不进入 GitHub 写入', async () => {
    const f = setup();
    recordReview(f.task);
    const verifyShipping = vi.fn(async () => ({ mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' }));
    const run = createCentralToonflowDeliveryJob({ ...f.options, verifyShipping });
    expect(await run(f.pool)).toMatchObject({ merged: 0 });
    expect(verifyShipping).toHaveBeenCalledWith(expect.objectContaining({
      db: f.pool, task: f.task, expected: expect.objectContaining({ runId, branch,
        candidate: { repo, pr, head, base, url } }),
    }));
    expect(f.readGitHub.mock.calls.every(([, request]) => request?.method == null)).toBe(true);
    verifyShipping.mockResolvedValue({ mode: 'explicit' });
    expect(await run(f.pool)).toMatchObject({ merged: 1 });
  });

  it('同一原单评审通过后精确 squash，再次扫描已合并 PR 不重复写入', async () => {
    const f = setup();
    recordReview(f.task);
    expect(await f.run(f.pool)).toMatchObject({ merged: 1, started: 0 });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, started: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([
      [f.paths.merge, { method: 'PUT', body: { sha: head, merge_method: 'squash' } }],
    ]);
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.mergeCommit);
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'POST')).toEqual([]);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each([
    ['自验', f => { f.task.result.independent_e2e.qa_actor = f.task.claimed_by; }],
    ['缺少基线观测', f => { delete f.task.result.independent_e2e.evidence[0].base; }],
    ['独立验收失败', f => { f.task.result.independent_e2e.codex.head.verdict = 'FAIL'; }],
    ['只有历史签名', f => { f.task.result.independent_e2e = { body: 'old', signature: 'old' }; }],
    ['不是现役写执行者', f => { f.actor.id++; }],
    ['同 id 的执行者登录名改变', f => { f.actor.login = 'unapproved-owner'; }],
    ['管理员可略过分支保护', f => { f.protection.enforce_admins.enabled = false; }],
    ['主干可强推', f => { f.protection.allow_force_pushes.enabled = true; }],
    ['取消 PR 审查要求', f => { delete f.protection.required_pull_request_reviews; }],
    ['非严格的基线检查', f => { f.protection.required_status_checks.strict = false; }],
    ['不要求解决讨论', f => { f.protection.required_conversation_resolution.enabled = false; }],
    ['保护中的 required check App 漂移', f => { f.protection.required_status_checks.checks[0].app_id++; }],
    ['当前 PR 草稿', f => { f.pull.draft = true; }],
    ['当前 PR 转向其他分支', f => { f.pull.base.ref = 'staging'; }],
    ['产品同名仓被替换', f => { f.pull.base.repo.id++; }],
    ['来源改为其他仓', f => { f.pull.head.repo.full_name = 'another/repo'; }],
    ['当前 PR HEAD 更新', f => { f.pull.head.sha = mergeSha; }],
    ['当前 PR 基线更新', f => { f.pull.base.sha = mergeSha; }],
    ['远端 master 更新', f => { f.master.object.sha = mergeSha; }],
    ['官方原生 check App 漂移', f => { f.check.app.id++; }],
    ['官方 run 绑定错误 PR', f => { f.native.pull_requests[0].number++; }],
    ['原任务终态已登记', f => { f.task.result.ship_terminal = { pr_state: 'MERGED' }; }],
    ['独立证据 错原运行', f => { f.task.result.independent_e2e.development_run_id = otherId; }],
    ['原单在锁定前换运行', f => { f.control.current = [structuredClone(f.task)]; f.control.current[0].payload.current_run_id = otherId; }],
    ['行锁遇到竞争', f => {
      const query = f.pool.query.getMockImplementation();
      f.pool.query.mockImplementation((sql, values) => {
        if (sql.includes('FOR UPDATE NOWAIT')) throw new Error('lock not available');
        return query(sql, values);
      });
    }],
  ])('%s 不写合并请求', async (_label, change) => {
    const f = setup();
    recordReview(f.task);
    change(f);
    expect(await f.run(f.pool)).toMatchObject({ merged: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([]);
  });

  it('初验成功后官方 run 尝试更新，不使用旧成功结果提交合并', async () => {
    const f = setup();
    recordReview(f.task);
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation(async (path, request) => {
      const response = await read(path, request);
      if (path === f.paths.jobs) f.native.run_attempt++;
      return response;
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, started: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([]);
  });

  it('核验官方工作流后再次读取 PR，改指其他分支时不写', async () => {
    const f = setup();
    recordReview(f.task);
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation(async (path, request) => {
      if (path === f.paths.check) f.pull.base.ref = 'staging';
      return read(path, request);
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, started: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([]);
  });

  it('同一任务在锁后重读且路由在该事务中核实', async () => {
    const f = setup();
    recordReview(f.task);
    expect(await f.run(f.pool)).toMatchObject({ merged: 1 });
    expect(f.pool.query.mock.calls.map(([sql]) => sql)).toEqual([
      expect.stringContaining('ORDER BY CASE'), 'BEGIN', expect.stringContaining('FOR UPDATE NOWAIT'), 'COMMIT',
    ]);
    const routeDb = f.verifyRoute.mock.calls[0][0];
    expect(routeDb).not.toBe(f.pool);
    expect(routeDb.release).toHaveBeenCalledOnce();
  });

  it('请求回执丢失后从同仓 PR 读取既有合并，无重复提交', async () => {
    const f = setup();
    recordReview(f.task);
    f.native.pull_requests = [];
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation(async (path, request) => {
      const response = await read(path, request);
      if (request?.method === 'PUT') throw new Error('merge response lost after accepted');
      return response;
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 1 });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, observed: 1, unavailable: 0 });
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.mergeCommit);
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toHaveLength(1);
  });

  it('GitHub 合并回包成功但父提交不符时不确认，也不改写或再提交', async () => {
    const f = setup();
    recordReview(f.task);
    f.commit.parents[0].sha = mergeSha;
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 1 });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, observed: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toHaveLength(1);
  });

  it.each([403, 405, 409])('GitHub 返回 %i 保持原任务，不使用替代合并命令', async status => {
    const f = setup();
    recordReview(f.task);
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation((path, request) => {
      if (request?.method === 'PUT') throw new Error(`GitHub ${status}`);
      return read(path, request);
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 1 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([
      [f.paths.merge, { method: 'PUT', body: { sha: head, merge_method: 'squash' } }],
    ]);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it('只观察此前已合并但无状态的原 PR，不事后补写', async () => {
    const f = setup();
    recordReview(f.task);
    Object.assign(f.pull, { state: 'closed', merged: true, merged_at: '2026-12-05T00:00:00Z', merge_commit_sha: mergeSha });
    expect(await f.run(f.pool)).toMatchObject({ observed: 1 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request)).toEqual([]);
  });

  it('GitHub 最新尝试在查验 job 时变化，不能用旧绿灯', async () => {
    const f = github();
    f.readGitHub.mockResolvedValueOnce({ workflow_runs: [structuredClone(f.native)] });
    f.native.run_attempt++;
    expect(await verifyToonflowNativeRegression({ pr, head, base }, branch, f.readGitHub)).toBe(false);
  });
});
