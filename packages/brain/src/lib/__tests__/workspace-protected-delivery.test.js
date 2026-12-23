import { describe, expect, it, vi } from 'vitest';
import { createWorkspaceProtectedDelivery, saveWorkspacePostMerge } from '../workspace-protected-delivery.js';
import { managedCiRecoveryMutationError } from '../coding-pathway-completion.js';

const repo = 'perfectuser21/zenithjoy-workspace';
const id = '1aa600fd-5a29-4c98-9f25-96c24ca43811';
const run = '61468a32-2b72-41ff-ba24-b14779864825';
const qa = '7c09f72e-46ed-262e-2584-e76aaf1a069f';
const route = '15ca79ba-7a7e-4c73-bfb6-166f71548439';
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const tree = 'd'.repeat(40);
const branch = 'cp-workspace-protected-delivery-fixture';
const actor = 'brain-tick-test';
const claimedAt = '2026-12-05T15:23:10.000Z';
const root = 'repos/' + repo;
const pullUrl = 'https://github.com/' + repo + '/pull/41';
const repoInfo = { id: 1149378826, full_name: repo, default_branch: 'main' };
const key = 'workspace_protected_delivery';
const gate = 'L3 Code Gate Passed';
const sourceRevision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';

function independentCandidate(task, pending) {
  const playbook = 'bug-fix';
  const criterion = '同候选原生回归通过';
  const sha256 = 'a'.repeat(64);
  const ref = '/fixture/native-gate.log';
  const identity = { source_revision: sourceRevision, playbook, actor };
  task.result.coding_pathway_selection = { ...identity, intent: '修复受管回归', acceptance: [criterion, ...pending] };
  Object.assign(task.result.ship_candidate, { schema_version: 1, stage: 'candidate', pr_state: 'OPEN', merged: false,
    evidence: [{ path: ref, sha256 }] });
  const recorded = { ...identity, task_id: id, head_sha: head, pr_url: pullUrl, evidence: [{ criterion, ref, sha256 }] };
  if (pending.length) task.result.coding_pathway_stage_verification = { ...recorded, stage: 'candidate', verdict: 'recorded', pending_criteria: pending };
  else task.result.coding_pathway_verification = { ...recorded, verdict: 'pass' };
  const proof = { schema_version: 'poteto-independent-e2e/v1', task_id: id, repo, pr: 41, base, head,
    development_run_id: run, development_actor: actor, qa_run_id: qa, qa_actor: 'independent-qa',
    source_revision: sourceRevision, playbook, verdict: 'PASS',
    codex: {
      base: { thread_id: '073c05a8-0294-4b44-a3be-7d9bc3b267a1', events_sha256: sha256, verdict: 'FAIL' },
      head: { thread_id: '032ae474-fd86-43c9-98a4-40fd0f73903e', events_sha256: sha256, verdict: 'PASS' },
    },
    evidence: [{ criterion, input_sha256: sha256, base: { observation: 'base fails', sha256 },
      head: { observation: 'head passes', sha256 } }, ...pending.map(criterion => ({ criterion, pending: 'after_merge' }))],
  };
  task.result.independent_e2e = proof;
}

function fixture({ pending = [], ready = true, overrideTask = {}, moved = false, badTree = false, conclusion = 'success',
  stageProof = { pending_criteria: pending }, enabled = true, ordinary = false, oldMerged = false, paths = ['README.md'], realProof = false, beforeHook, request, replyLost = false } = {}) {
  const task = { id, status: 'in_progress', claimed_by: actor, claimed_at: new Date(claimedAt), run_status: 'running', run_ended_at: null, executor_kind: 'external-worker', task_type: 'codex_dev',
    payload: { branch, repo: 'zenithjoy-workspace', base_repo: repo, base_sha: base, work_kind: 'coding_mutation',
      routing_receipt_id: route, current_run_id: run },
    coding_launch: { schema_version: 'fleet-coding-inspect/v1', status: 'running', task_id: id, run_id: run,
      repo, branch, machine_id: 'us-mac-m4', account_id: 'team6' },
    route_receipt: { id: route, repo: 'zenithjoy-workspace', pipeline: 'agent_development', work_kind: 'coding_mutation',
      evidence: { branch, base_sha: base } },
    result: { independent_e2e: { qa_run_id: qa }, ship_candidate: { task_id: id, actor, repo, pr_number: 41, pr_url: pullUrl, head_sha: head },
      coding_pathway_stage_verification: { pending_criteria: pending } }, ...overrideTask };
  let closed = oldMerged;
  let nativeReady = ready;
  const pull = () => ({ html_url: pullUrl, number: 41, state: closed ? 'closed' : 'open', draft: false, merged: closed,
    changed_files: paths.length, mergeable: true, mergeable_state: nativeReady ? 'clean' : 'blocked', head: { sha: head, ref: branch, repo: repoInfo },
    base: { sha: base, ref: 'main', repo: repoInfo },
    merge_commit_sha: closed ? merge : null, merged_at: closed ? '2026-12-05T15:50:34Z' : null });
  const readGitHub = vi.fn(async (path, options) => {
    if (path === root + '/pulls/41') return pull();
    if (path === root + '/pulls/41/files?per_page=100') return paths.map(filename => ({ filename }));
    if (path === root + '/git/ref/heads/main') return { ref: 'refs/heads/main', object: { type: 'commit', sha: moved ? tree : closed ? merge : base } };
    if (path === root + '/compare/' + merge + '...' + tree) return { status: 'diverged' };
    if (path === root + '/branches/main/protection') return { enforce_admins: { enabled: true },
      required_status_checks: { strict: true, checks: [{ context: gate, app_id: 15368 }] } };
    if (path.startsWith(root + '/commits/' + head + '/check-runs?')) return { total_count: 1,
      check_runs: [{ name: gate, head_sha: head, app: { id: 15368 }, status: 'completed', conclusion }] };
    if (path.startsWith(root + '/contents/.github/workflows/ci-l3-code.yml?')) return {
      path: '.github/workflows/ci-l3-code.yml', type: 'file', sha: tree };
    if (path === root + '/git/commits/' + head) return { sha: head, tree: { sha: tree } };
    if (path === root + '/git/commits/' + merge) return { sha: merge, parents: [{ sha: base }],
      tree: { sha: badTree ? head : tree } };
    if (path === root + '/pulls/41/merge') {
      expect(options).toEqual({ method: 'PUT', body: { sha: head, merge_method: 'squash' } });
      closed = true;
      if (replyLost) throw Error('GitHub 合并已生效但回包丢失');
      return { merged: true, sha: merge };
    }
    throw Error('未预期的 GitHub 出站请求 ' + path);
  });
  const client = { query: vi.fn(async (sql, args) => {
    if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK') return {};
    if (sql.includes('FOR UPDATE OF t NOWAIT') || sql.includes('LIMIT 2 FOR UPDATE NOWAIT')) return { rows: [task] };
    if (sql.includes('UPDATE task_runs')) {
      task.shipping_authority = args[2];
      return { rows: [{ authorization: args[2] }] };
    }
    if (sql.includes('INSERT INTO task_events')) return { rowCount: 1 };
    if (sql.includes("'workspace_protected_delivery_failure'")) {
      task.result.workspace_protected_delivery_failure = args[1];
      return { rows: [{ result: task.result }] };
    }
    if (sql.includes("RETURNING result->'workspace_post_merge_verification' AS proof")) {
      task.result.workspace_post_merge_verification = args[1];
      return { rows: [{ proof: args[1] }] };
    }
    if (sql.includes('UPDATE tasks SET result = result || $2::jsonb')) {
      task.result = { ...task.result, ...args[1] };
      return { rows: [{ result: task.result }] };
    }
    if (sql.includes('UPDATE tasks SET result')) {
      task.result = { ...task.result, ship_terminal: args[1], [key]: args[2] };
      return { rows: [{ result: task.result }] };
    }
    throw Error('未预期的数据库调用 ' + sql);
  }), release: vi.fn() };
  const pool = { query: vi.fn(async sql => ({ rows: sql.includes('ORDER BY CASE WHEN')
    ? (task.status === 'in_progress' ? [{ id: task.id }] : []) : [task] })), connect: vi.fn(async () => client) };
  const finalize = vi.fn(async (_client, _id, status, options) => {
    task.status = status;
    task.result = { ...task.result, ...options.mergeResult };
    return { rowCount: 1, task: { status, result: task.result } };
  });
  const terminalHook = vi.fn(() => beforeHook?.(client, task));
  const verifyIndependent = vi.fn(() => ({ verdict: 'PASS', qa_run_id: qa, pending_criteria: pending }));
  const getCandidate = vi.fn(async () => [task]);
  if (realProof) independentCandidate(task, pending);
  // Untrusted task JSON cannot grant a merge request. Only the trusted live Fleet channel can.
  task.result.workspace_protected_shipping_request = { task_id: id, head, action: 'request_merge' };
  const inspectShipping = vi.fn(async () => request === false ? null : ({
    schema_version: 'fleet-coding-shipping/v1', status: 'requested', request_nonce: qa,
    task_id: id, run_id: run, repo, branch, pr: 41, base, head, ...request,
  }));
  const job = createWorkspaceProtectedDelivery({
    env: ordinary ? {} : enabled ? { POTETO_WORKSPACE_DELIVERY_TASK_ID: id, POTETO_WORKSPACE_DELIVERY_HEAD: head } : { BRAIN_PREVIEW: 'true' },
    inspectShipping,
    readGitHub, getCandidate, finalize, terminalHook,
    ...(!realProof && { verifyCandidate: () => stageProof, verifyIndependent, fullEvidence: () => !pending.length }),
  });
  return { task, client, pool, job, readGitHub, finalize, terminalHook, verifyIndependent, getCandidate, inspectShipping, passNativeGate: () => { nativeReady = true; } };
}

function shippingFixture(options = {}) {
  const f = fixture({ ...options, realProof: true });
  const { coding_pathway_selection, ship_candidate } = f.task.result;
  const [criterion] = coding_pathway_selection.acceptance;
  const evidence = { ...ship_candidate.evidence[0], command: 'node verify.mjs', result: 'PASS',
    verifier: 'independent-reviewer', head_sha: head };
  f.task.result = { coding_pathway_selection, ship_candidate: { ...ship_candidate, current_run_id: run,
    facts: ['独立实跑覆盖目标候选'], evidence: [evidence], dod_evidence: { [criterion]: evidence.sha256 } } };
  return f;
}

describe('Workspace 受管同候选交付', () => {
  it('直接消费 engine-ship 的独立验证报告和 DoD，无需第二份回执', async () => {
    const f = shippingFixture({ ordinary: true });
    expect(await f.job(f.pool)).toMatchObject({ evaluated: 1, completed: 1 });
    expect(f.task.shipping_authority).toMatchObject({ verifier: 'independent-reviewer', head, base });
    expect(f.task.result.ship_terminal).toMatchObject({ merge_sha: merge, pending_criteria: [] });
  });

  it('同候选追加后置 DoD 后只读回已合并提交', async () => {
    const f = shippingFixture({ pending: ['上线后核验'] });
    expect(await f.job(f.pool)).toBe('merged_pending');
    expect(f.finalize).not.toHaveBeenCalled();
    const candidate = f.task.result.ship_candidate;
    const post = { path: '/fixture/post.log', sha256: '3'.repeat(64), command: 'node post.mjs', result: 'PASS' };
    candidate.evidence.push(post);
    candidate.dod_evidence['上线后核验'] = post.sha256;
    expect(await f.job(f.pool)).toBe('completed');
    expect(f.readGitHub.mock.calls.filter(([path]) => path.endsWith('/merge'))).toHaveLength(1);
  });

  it('拒绝不匹配或失败的独立报告，保留先前拒绝和原执行权', async () => {
    for (const mutate of [
      r => { r.ship_candidate.evidence[0].verifier = actor; },
      r => { r.ship_candidate.evidence[0].head_sha = merge; },
      r => { r.ship_candidate.evidence[0].result = 'FAIL'; },
      r => { r.coding_pathway_qa_failure = { head }; },
      r => { r.ship_candidate.current_run_id = qa; },
      r => { r.ship_candidate.dod_evidence = {}; },
      r => { r.ship_candidate.evidence.push({ path: '/fixture/fail', sha256: 'a'.repeat(64), command: 'node test.mjs', result: 'FAIL' }); },
    ]) {
      const f = shippingFixture();
      mutate(f.task.result);
      expect(await f.job(f.pool)).toBe('held');
      expect(f.readGitHub).not.toHaveBeenCalled();
    }
  });

  it('从受保护的普通 Workspace 运行接收精确候选，无需为 PR 设置环境变量', async () => {
    const f = fixture({ ordinary: true, realProof: true });
    expect(await f.job(f.pool)).toMatchObject({ evaluated: 1, completed: 1 });
    expect(f.task.shipping_authority).toMatchObject({ task_id: id, run_id: run, branch, head, base, request_nonce: qa });
    expect(f.readGitHub.mock.calls.filter(([path]) => path.endsWith('/merge'))).toHaveLength(1);
    expect(f.finalize).toHaveBeenCalledOnce();
    expect(await f.job(f.pool)).toMatchObject({ evaluated: 0, completed: 0 });
  });

  it('原运行撤回已记账的请求时只能读回，不能在门禁稍后转绿后发起合并', async () => {
    const f = fixture({ ready: false });
    expect(await f.job(f.pool)).toBe('held');
    expect(f.task.shipping_authority).toMatchObject({ task_id: id, run_id: run, head });
    f.passNativeGate();
    f.inspectShipping.mockResolvedValue(null);
    expect(await f.job(f.pool)).toBe('held');
    expect(f.readGitHub.mock.calls.filter(([path]) => path.endsWith('/merge'))).toHaveLength(0);
  });

  it('独立验收、原生门禁和当前基线通过后按 HEAD 合并并自动结原单', async () => {
    const f = fixture();
    expect(await f.job(f.pool)).toBe('completed');
    expect(f.readGitHub).toHaveBeenCalledWith(root + '/pulls/41/merge', { method: 'PUT', body: { sha: head, merge_method: 'squash' } });
    expect(f.finalize.mock.calls[0][3]).toMatchObject({ codingMergeProof: { prUrl: pullUrl, headSha: head },
      mergeResult: { ship_terminal: { merge_sha: merge, pending_criteria: [] }, handoff: { verdict: 'PASS' } } });
    expect(f.terminalHook).toHaveBeenCalledOnce();
    expect(f.client.query.mock.calls.at(-1)[0]).toBe('COMMIT');
  });

  it('复用真实 Poteto 候选校验和双版实测且保留显式下一棒', async () => {
    const steps = [{ kind: 'dispatch_headless', title: '复核已发布的变更' }];
    const f = fixture({ realProof: true, beforeHook: (db, task) => {
      expect(db.query.mock.calls.at(-1)[0]).toBe('COMMIT');
      expect(task.result.handoff.next_steps).toEqual(steps);
    } });
    f.task.result.handoff = { task_id: id, verdict: 'PASS', next_steps: steps };
    expect(await f.job(f.pool)).toBe('completed');
    const stale = fixture({ realProof: true });
    stale.task.result.independent_e2e.head = merge;
    expect(await stale.job(stale.pool)).toBe('held');
    expect(stale.readGitHub).not.toHaveBeenCalled();
  });

  it('缺后置生产证据时只登记同候选的真实合并', async () => {
    const f = fixture({ pending: ['生产活动实际结果'] });
    expect(await f.job(f.pool)).toBe('merged_pending');
    expect(f.task.result.ship_terminal).toMatchObject({ merge_sha: merge, pending_criteria: ['生产活动实际结果'] });
    expect(f.finalize).not.toHaveBeenCalled();
    expect(f.terminalHook).not.toHaveBeenCalled();
  });

  it('后置独立证据只结一次案，并且保留原授权和合并前证据', async () => {
    const pending = ['生产活动实际结果'];
    const f = fixture({ pending, realProof: true });
    expect(await f.job(f.pool)).toBe('merged_pending');
    const { shipping_authority: authority } = f.task;
    const pre = structuredClone(f.task.result.independent_e2e);
    const hex = 'e'.repeat(64);
    const proof = {
      schema_version: 'poteto-workspace-post-merge/v1', phase: 'post-merge', task_id: id, repo, pr: 41, base, head,
      development_run_id: run, development_actor: actor, playbook: 'bug-fix', source_revision: sourceRevision,
      pre_merge_run_id: pre.qa_run_id,
      owner_request_nonce: authority.request_nonce, claim_epoch: authority.claim_epoch, route_id: route,
      merge_sha: merge, merge_tree: tree, qa_run_id: '842c8948-1a3b-4458-8be3-e9d16ddc6a79',
      qa_actor: 'post-merge-reviewer', input_sha256: hex,
      codex: { verdict: 'PASS', thread_id: '75002d3c-a6d2-436a-a069-ff58b26f4460', events_sha256: hex },
      evidence: [{ criterion: pending[0], observation: '实际运行只读凭证', sha256: hex }],
    };
    const changed = override => ({ ...proof, ...override });
    for (const wrong of [undefined, { body: 'legacy', signature: 'legacy' }, changed({ codex: { ...proof.codex, verdict: 'FAIL' } }),
      ...['phase', 'task_id', 'repo', 'pr', 'base', 'head', 'development_run_id', 'development_actor', 'merge_sha', 'merge_tree',
        'owner_request_nonce', 'pre_merge_run_id', 'claim_epoch', 'route_id'].map(key => changed({ [key]: 'wrong' })),
      changed({ evidence: [{ ...proof.evidence[0], case_id: 'incomplete' }] }),
      changed({ qa_run_id: qa }), changed({ qa_actor: actor }), changed({ evidence: [] })]) {
      expect(await saveWorkspacePostMerge({ pool: f.pool, taskId: id, proof: wrong,
        env: { POTETO_WORKSPACE_DELIVERY_TASK_ID: id, POTETO_WORKSPACE_DELIVERY_HEAD: head }, readGitHub: f.readGitHub })).toBeNull();
      expect(await f.job(f.pool)).toBe('merged_pending');
      expect(f.task.result.ship_terminal.pending_criteria).toEqual(pending);
      expect(f.finalize).not.toHaveBeenCalled();
    }

    const good = proof;
    const accept = () => saveWorkspacePostMerge({ pool: f.pool, taskId: id, proof: good,
      env: { POTETO_WORKSPACE_DELIVERY_TASK_ID: id, POTETO_WORKSPACE_DELIVERY_HEAD: head }, readGitHub: f.readGitHub });
    expect(managedCiRecoveryMutationError({ workspace_post_merge_verification: good })?.code)
      .toBe('WORKSPACE_PROTECTED_DELIVERY_RESULT_RESERVED');
    expect(await accept()).toMatchObject({ merge_sha: merge, merge_tree: tree });
    expect(await accept()).toMatchObject({ merge_sha: merge, merge_tree: tree });
    expect(f.client.query.mock.calls.filter(([sql]) => sql.includes(" AS proof"))).toHaveLength(1);
    expect(await f.job(f.pool)).toBe('completed');
    expect(await f.job(f.pool)).toBe('held');
    expect(f.task.result.ship_terminal.pending_criteria).toEqual([]);
    expect(f.task.result.workspace_post_merge_verification).toEqual(good);
    expect(f.task.result.independent_e2e).toEqual(pre);
    expect(f.task.shipping_authority).toEqual(authority);
    expect(f.task.result.coding_pathway_stage_verification.pending_criteria).toEqual(pending);
    expect(f.task.result.coding_pathway_verification.evidence.map(item => item.criterion))
      .toEqual(f.task.result.coding_pathway_selection.acceptance);
    expect(f.finalize).toHaveBeenCalledOnce();
    expect(f.terminalHook).toHaveBeenCalledOnce();
    expect(f.readGitHub.mock.calls.filter(([path]) => path.endsWith('/merge'))).toHaveLength(1);
  });

  it('即使存在独立实测，目标候选的原生 CI 失败仍不可交付', async () => {
    for (const oldMerged of [false, true]) {
      const f = fixture({ realProof: true, oldMerged, conclusion: 'failure' });
      expect(await f.job(f.pool)).toBe('held');
      expect(f.readGitHub.mock.calls.some(([path]) => path.endsWith('/merge'))).toBe(false);
      expect(f.finalize).not.toHaveBeenCalled();
    }
  });

  it('已合并但目标主线不包含合并提交时拒绝结单', async () => {
    const f = fixture({ oldMerged: true, moved: true });
    expect(await f.job(f.pool)).toBe('held');
    expect(f.finalize).not.toHaveBeenCalled();
  });

  it('回执丢失后读回已合并 PR，从结案续接且不再次请求合并', async () => {
    const f = fixture({ oldMerged: true });
    expect(await f.job(f.pool)).toBe('completed');
    expect(f.readGitHub.mock.calls.some(([path]) => path.endsWith('/merge'))).toBe(false);
    expect(f.finalize).toHaveBeenCalledOnce();
  });

  it('同头分支保护未就绪、基线漂移或未取得指定授权时保持开放', async () => {
    for (const args of [{ ready: false }, { moved: true }, { enabled: false },
      { overrideTask: { executor_kind: 'headed-session' } }]) {
      const f = fixture(args);
      expect(await f.job(f.pool)).toMatch(/^(held|disabled)$/);
      expect(f.readGitHub.mock.calls.some(([path]) => path.endsWith('/merge'))).toBe(false);
      expect(f.finalize).not.toHaveBeenCalled();
      if (args.enabled === false) expect(f.pool.connect).not.toHaveBeenCalled();
    }
  });

  it('试点配置、同头独立证据与 CI 都不能替代原 owner 的受保护请求', async () => {
    for (const args of [{ request: false }, { request: { run_id: qa } },
      { request: { status: 'not_found' } }, { request: { head: merge } }]) {
      const f = fixture(args);
      expect(await f.job(f.pool)).toBe('held');
      expect(f.readGitHub).not.toHaveBeenCalled();
    }
  });

  it('授权先持久化，GitHub 合并回包丢失并且 Worker 已退出后继续同一原单', async () => {
    const f = fixture({ replyLost: true });
    await expect(f.job(f.pool)).rejects.toThrow('回包丢失');
    expect(f.task.shipping_authority).toMatchObject({ task_id: id, run_id: run, head, base,
      actor, claim_epoch: claimedAt, route_id: route, request_nonce: qa });
    expect(f.client.query.mock.calls.some(([sql]) => sql.includes("INSERT INTO task_events"))).toBe(true);
    f.task.run_status = 'success';
    f.task.run_ended_at = new Date();
    f.inspectShipping.mockRejectedValue(Error('原执行器已退出'));
    expect(await f.job(f.pool)).toBe('completed');
    expect(f.inspectShipping).toHaveBeenCalledOnce();
    expect(f.readGitHub.mock.calls.filter(([path]) => path.endsWith('/merge'))).toHaveLength(1);
  });

  it('已记账授权不能跨替换后的 claim 或路由重放', async () => {
    for (const mutate of [
      task => { task.claimed_at = new Date('2026-12-05T15:24:10.000Z'); },
      task => { task.route_receipt.id = task.payload.routing_receipt_id = qa; },
    ]) {
      const f = fixture({ replyLost: true });
      await expect(f.job(f.pool)).rejects.toThrow('回包丢失');
      const priorCalls = f.readGitHub.mock.calls.length;
      mutate(f.task);
      expect(await f.job(f.pool)).toBe('held');
      expect(f.readGitHub.mock.calls).toHaveLength(priorCalls);
      expect(f.finalize).not.toHaveBeenCalled();
    }
  });

  it('授权至加锁期间 owner claim 变化时不给旧请求合并权', async () => {
    const f = fixture();
    f.pool.connect.mockImplementationOnce(async () => {
      f.task.claimed_at = new Date('2026-12-05T15:24:10.000Z');
      return f.client;
    });
    expect(await f.job(f.pool)).toBe('held');
    expect(f.readGitHub).not.toHaveBeenCalled();
  });

  it('没有独立证据或候选归属多单时不触碰 GitHub', async () => {
    for (const mutate of [f => f.verifyIndependent.mockReturnValueOnce(null),
      f => f.getCandidate.mockResolvedValueOnce([{ id }, { id: run }])]) {
      const f = fixture();
      mutate(f);
      expect(await f.job(f.pool)).toBe('held');
      expect(f.readGitHub).not.toHaveBeenCalled();
    }
  });

  it('合并树与候选树不一致时留下独立失败回执并保留原任务', async () => {
    const f = fixture({ badTree: true });
    expect(await f.job(f.pool)).toBe('merge_unconfirmed');
    expect(f.task.result.workspace_protected_delivery_failure).toMatchObject({ code: 'WORKSPACE_SQUASH_TREE_MISMATCH',
      task_id: id, run_id: run, pr: 41, base, head, merge_sha: merge });
    expect(f.task.result.ship_terminal).toBeUndefined();
    expect(f.finalize).not.toHaveBeenCalled();
  });

  it('候选改动 GitHub 受信任工作流时拒绝中央合并', async () => {
    const f = fixture({ paths: ['README.md', '.github/workflows/ci-l4-runtime.yml'] });
    expect(await f.job(f.pool)).toBe('held');
    expect(f.readGitHub.mock.calls.some(([path]) => path.endsWith('/merge'))).toBe(false);
  });
});
