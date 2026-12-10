import { describe, expect, it, vi } from 'vitest';
import { routeWork } from '../../work-router.js';
import { createRoutedTask } from '../../work-routing-store.js';
import { assertInvestigationMapOwnership } from '../coding-investigation-relay.js';
import { applyHandoffBriefDelta } from '../project-brief-apply.js';
import { materializeNextSteps, prepareHandoffForWrite } from '../relay-baton.js';

const sha = 'a'.repeat(40);
const blobSha = 'b'.repeat(40);
const task = { id: '173a004a-7474-4faa-a521-faacac92657e', task_type: 'research', status: 'completed', payload: {} };
const frozen = {
  original_input: '给 perfectuser21/zenithjoy-workspace 修复登录后刷新白屏问题。',
  source_repo: 'perfectuser21/zenithjoy-workspace', repo: 'zenithjoy-workspace', base_ref: 'refs/heads/main',
  base_sha: sha, change_kind: 'bugfix', source_revision: '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7',
  project_id: null, goal_id: null,
};
const findings = { intent: '修复登录状态恢复时的白屏', acceptance: ['刷新后能看到主页'], evidence: [{ path: 'src/login.js', blob_sha: blobSha }] };
const step = { kind: 'dispatch_headless', title: '修复登录白屏', map_scope_hint: ['login'], coding_investigation: findings };
async function replay(steps, { original = frozen, current = task, blob = blobSha, verdict = 'PASS', child = null, source = { base_ref: frozen.base_ref, base_sha: sha } } = {}) {
  const db = { query: vi.fn(async sql => {
    if (sql.includes('work_routing_receipts')) return { rows: original ? [{ coding_investigation: original, child_id: child?.id, child_title: child?.title }] : [] };
    return { rows: [] };
  }) };
  const create = vi.fn(async (_, req) => ({ task: { id: 'child', title: req.title } }));
  const readSource = vi.fn(async () => source);
  const resolvePath = vi.fn(async () => ({ type: 'blob', mode: '100644', sha: blob }));
  const { handoff } = prepareHandoffForWrite(current, { verdict, next_steps: steps });
  const result = await materializeNextSteps(db, current, handoff, { createRoutedTask: create, resolveInvestigationPath: resolvePath, readInvestigationSource: readSource });
  return { result, create, resolvePath, readSource, db };
}

describe('只读编码调查从原请求接力', () => {
  it('从正式回执读取调查授权与范围，固定源码证明随实际开发单交接', async () => {
    const { result, create, resolvePath } = await replay([step]);
    expect(result.tasks).toHaveLength(1);
    expect(resolvePath).toHaveBeenCalledWith({ repo: frozen.source_repo, headSha: sha, path: 'src/login.js' });
    const req = create.mock.calls[0][1];
    expect(req).toMatchObject({ parent_task_id: task.id, requested_task_type: 'codex_dev', mutation_intent: 'write',
      repo_hint: frozen.source_repo, declared_change_kind: 'bugfix', base_sha: sha, map_scope_hint: ['login'] });
    expect(req.description).toContain(frozen.original_input);
    expect(req.description).toContain(findings.intent);
    expect(req.description).toContain(findings.acceptance[0]);
    expect(req.description).toContain(blobSha);
  });
  it('普通仓按冻结的默认分支交给现役 writer 决定写权', async () => {
    const slug = 'perfectuser21/classroom-exam-platform';
    const original = { ...frozen, repo: 'classroom-exam-platform', source_repo: slug,
      original_input: '修复 classroom-exam-platform 的登录刷新白屏', base_ref: 'refs/heads/trunk' };
    const source = { base_sha: sha, base_ref: original.base_ref };
    const { create, resolvePath } = await replay([step], { original, source });
    expect(create).toHaveBeenCalledTimes(1);
    expect(resolvePath).toHaveBeenCalledWith({ repo: slug, headSha: sha, path: 'src/login.js' });
    const candidate = create.mock.calls[0][1];
    expect(candidate).toMatchObject({ repo_hint: slug, base_sha: sha, metadata: { base_ref: 'refs/heads/trunk' } });
    expect(() => routeWork(candidate, [{ repo: original.repo, aliases: [slug] }])).toThrow('agent_repo_unsupported');
  });
  it.each([
    ['切换仓库', [{ ...step, repo_hint: 'perfectuser21/cecelia' }]],
    ['切换提交', [{ ...step, base_sha: 'c'.repeat(40) }]],
    ['切换类别', [{ ...step, change_kind: 'new_capability' }]],
    ['借壳', [{ ...step, task_type: 'data' }]],
    ['无证据', [{ ...step, coding_investigation: { ...findings, evidence: [] } }]],
    ['缺需求', [{ ...step, coding_investigation: { ...findings, acceptance: [] } }]],
    ['假冒文件', [{ ...step, coding_investigation: { ...findings, evidence: [{ path: '../other/private', blob_sha: blobSha }] } }]],
    ['普通操作', [{ kind: 'task', task_type: 'research', title: '另建调查再开发' }]],
    ['多开', [step, step]],
    ['附带决策', [step, { kind: 'decision', title: '给额外仓库发许可' }]],
  ])('%s时没有写入', async (_label, steps) => {
    const { result, create, db } = await replay(steps);
    expect(create).not.toHaveBeenCalled();
    expect(result.tasks).toEqual([]);
    expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/i.test(sql))).toBe(false);
  });
  it('真实 blob 不符或无有效终态不能写入', async () => {
    for (const options of [{ blob: 'd'.repeat(40) }, { verdict: 'FAIL' }, { current: { ...task, status: 'in_progress' } }]) {
      expect((await replay([step], options)).create).not.toHaveBeenCalled();
    }
  });
  it('GitHub 写权限撤销或默认 ref 变更后保留调查', async () => {
    for (const source of [null, { base_ref: 'refs/heads/replaced', base_sha: sha }]) {
      expect((await replay([step], { source })).create).not.toHaveBeenCalled();
    }
  });
  it('上游临时离线仍读回已有的正式开发子单', async () => {
    const child = { id: 'original-child', title: '实际开发原单' };
    const { result, readSource, resolvePath, create } = await replay([step], { child, source: null });
    expect(result.tasks).toEqual([{ ...child, reused: true }]);
    expect(create).not.toHaveBeenCalled();
    expect(resolvePath).not.toHaveBeenCalled();
    expect(readSource).not.toHaveBeenCalled();
  });
  it('普通 writer 不得占用固定接力键', async () => {
    const db = { query: vi.fn() };
    await expect(createRoutedTask(db, { source: 'child', source_id: 'coding-investigation-continuation:' + task.id }))
      .rejects.toThrow('invalid_coding_investigation_source');
    expect(db.query).not.toHaveBeenCalled();
  });
  it('简报的额外派单不能绕过调查的单步交接', async () => {
    const db = { query: vi.fn(async () => ({ rows: [{coding_investigation: frozen}] })) };
    expect(await applyHandoffBriefDelta(db, { ...task, project_id: task.id }, {
      brief_delta: { add_steps: [{ title: '另开操作' }] },
    })).toBe(null);
    expect(db.query).toHaveBeenCalledTimes(1);
  });
  it('冒用任务 payload 或未登记的结构化调查也不能派发开发', async () => {
    const current = { ...task, payload: { coding_investigation: frozen } };
    expect((await replay([step], { original: null, current })).create).not.toHaveBeenCalled();
    expect((await replay([step], { original: null })).create).not.toHaveBeenCalled();
  });
});

describe('调查引用须属于本仓现行地图的声明范围', () => {
  const rows = [
    { node_key: 'site', attributes: { path_prefixes: ['src/'] } },
    { node_key: 'login', attributes: { exact_paths: ['src/login.js'] } },
  ];
  const decision = { repo: frozen.repo, pipeline: 'agent_development', map_scope: ['login'] };
  const claim = { origin: frozen, findings };
  const db = nodes => ({ query: vi.fn(async () => ({ rows: nodes })) });
  it('精确文件归属优先于父目录，事务锁住已发布地图', async () => {
    const pool = db(rows);
    await assertInvestigationMapOwnership(pool, decision, claim);
    expect(pool.query.mock.calls[0][0]).toContain('FOR SHARE OF mapping, projection, manifest, node');
  });
  it('节点名或文件存在不足以单独授权，含糊归属与额外范围也拒绝', async () => {
    for (const scope of [['site'], ['login', 'site'], ['unknown']]) {
      await expect(assertInvestigationMapOwnership(db(rows), { ...decision, map_scope: scope }, claim))
        .rejects.toThrow('coding_investigation_unverified');
    }
    await expect(assertInvestigationMapOwnership(db([...rows, { ...rows[1], node_key: 'collision' }]), decision, claim))
      .rejects.toThrow('coding_investigation_unverified');
    await expect(assertInvestigationMapOwnership(db(rows), { ...decision, repo: 'another' }, claim))
      .rejects.toThrow('coding_investigation_unverified');
  });
});
