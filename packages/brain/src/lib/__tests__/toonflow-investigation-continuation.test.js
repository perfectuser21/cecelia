import { describe, expect, it, vi } from 'vitest';
import { assertInvestigationMapOwnership, investigationContinuation } from '../coding-investigation-relay.js';

const repo = 'perfectuser21/zenithjoy-toonflow';
const head = '1'.repeat(40);
const blob = '2'.repeat(40);
const units = ['src/video.js', 'src/refresh.js'];
const origin = { repo, source_repo: repo, original_input: '修复两个文件 src/video.js 和 src/refresh.js', change_kind: 'bugfix',
  base_ref: 'refs/heads/master', base_sha: head, requested_paths: units, requested_paths_complete: true };
const task = { id: 'a', task_type: 'research', status: 'completed' };
const findings = { intent: '修复视频刷新', acceptance: ['两个文件的用例均验证刷新成功'],
  evidence: units.map(path => ({ path, blob_sha: blob })) };
const functionalScopes = ['batch_mashup'];
const step = { title: '修复视频刷新', kind: 'dispatch_headless', map_scope_hint: functionalScopes };
const decision = { repo: 'zenithjoy-toonflow', pipeline: 'agent_development', map_scope: ['toonflow_managed_coding'] };
const lookup = { readInvestigationSource: async () => ({ base_ref: origin.base_ref, base_sha: head }),
  resolveInvestigationPath: async () => ({ type: 'blob', mode: '100644', sha: blob }) };
const run = (contract, evidence = findings.evidence, hints = functionalScopes) =>
  investigationContinuation(task, contract, { verdict: 'PASS' },
    [{ ...step, map_scope_hint: hints, coding_investigation: { ...findings, evidence } }], lookup);

describe('受管仓调查核对冻结文件与功能范围', () => {
  it('已覆盖目标的开发路由使用原仓执行范围', async () => {
    expect(await run(origin)).toMatchObject({ repo_hint: repo, base_sha: head, map_scope_hint: decision.map_scope });
  });
  it('只提供同功能的部分文件或无关文件不能承接', async () => {
    for (const evidence of [[findings.evidence[0]], [{ path: 'README.md', blob_sha: blob }]]) {
      await expect(run(origin, evidence)).rejects.toThrow('coding_investigation_unverified');
    }
  });
  it('未读全显式目标、仓级 scope 冒充功能、丢失冻结列表均拒绝', async () => {
    await expect(run({ ...origin, requested_paths_complete: false })).rejects.toThrow('coding_investigation_unverified');
    await expect(run({ ...origin, requested_paths: undefined })).rejects.toThrow('coding_investigation_unverified');
    await expect(run(origin, findings.evidence, decision.map_scope)).rejects.toThrow('coding_investigation_unverified');
  });
  it('writer 准确读回每个原目标的功能、活动地图与版本；跨功能声明保持拒绝', async () => {
    const rows = [{ node_key: 'batch_mashup', attributes: { exact_paths: units }, manifest_id: 'manifest', run_id: 'run' }];
    const db = { query: vi.fn(async () => ({ rows })) };
    const contract = { origin, findings, functionalScopes };
    const scope = await assertInvestigationMapOwnership(db, decision, contract);
    expect(scope).toEqual({ manifestVersionId: 'manifest', projectionRunId: 'run',
      owners: units.map(path => ({ path, nodeKey: 'batch_mashup' })) });
    expect(db.query.mock.calls[0][0]).toContain('FOR SHARE OF mapping, projection, manifest, node');
    expect(db.query.mock.calls[0][1]).toEqual([decision.repo, repo]);
    await expect(assertInvestigationMapOwnership(db, decision, { ...contract, functionalScopes: ['another'] }))
      .rejects.toThrow('coding_investigation_unverified');
    await expect(assertInvestigationMapOwnership(db, decision,
      { ...contract, findings: { ...findings, evidence: [findings.evidence[0]] } }))
      .rejects.toThrow('coding_investigation_unverified');
  });
  it('writer 在活动归属变化时拒绝开单', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    await expect(assertInvestigationMapOwnership(db, decision, { origin, findings, functionalScopes }))
      .rejects.toThrow('coding_investigation_unverified');
    expect(db.query).toHaveBeenCalled();
  });
});
