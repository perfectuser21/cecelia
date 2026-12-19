import {randomUUID} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';
import {sha, observed_at, attempt, seal, fixture} from '../../__tests__/fixtures/workspace-candidate.js';
import {readWorkspaceObservations} from '../workspace-candidate-observations.js';

vi.mock('../../db.js', () => ({default: {}}));

function read(...rows) {
  return readWorkspaceObservations({query: async () => ({rows})}, sha);
}

describe('Workspace 候选安装观测', () => {
  it('双机同批次允许冻结组件多版本，按目标输出稳定证据', async () => {
    const rows = [fixture('mmv'), fixture('xian-m4')];
    expect(await read(...rows.slice().reverse())).toEqual({
      pilot: 50464836382, run: 50467926438, attempt: 1,
      hosts: rows.map(({release, observation}) => ({
        target: release.target, release_id: release.id, observation_id: observation.id,
        manifest_sha256: release.manifest_sha256, observed_at,
      })),
    });
  });
  it('拒绝缺机、重复、歧义和混批', async () => {
    const a = fixture('mmv'), b = fixture('xian-m4');
    await expect(read(a)).rejects.toThrow();
    await expect(read(a, fixture('mmv'))).rejects.toThrow();
    await expect(read(a, b, fixture('mmv'))).rejects.toThrow();
    await expect(read(a, fixture('xian-m4', 'github:1:2:1:candidate'))).rejects.toThrow();
  });
  it.each(['github:1:2:0:candidate', 'github:1:2:1', 'github:9007199254740992:2:1:candidate'])(
    '拒绝不合法身份 %s', async key => {
      await expect(read(fixture('mmv', key), fixture('xian-m4', key))).rejects.toThrow();
    });
  it.each([
    ['非本环境', (r, o) => { r.environment = o.payload.environment = 'production'; }],
    ['组件漂移', (_, o) => { o.payload.components.pop(); }],
    ['未含合并版本', (r, o) => { r.payload.components.splice(1, 1); o.payload.components.splice(1, 1); }],
    ['错误发布', (_, o) => { o.release_id = randomUUID(); }],
    ['错误采集者', (_, o) => { o.collector = o.payload.collector = 'other'; }],
    ['错误证据', (_, o) => { o.evidence_ref = o.payload.evidence_ref = 'bad'; }],
    ['回执字段不一致', (_, o) => { o.payload.attempt_key = 'other'; }],
    ['事件目标不一致', (_, o) => { o.event_key = o.payload.event_key = attempt + ':mmv'; }],
    ['时间不符', (_, o) => { o.observed_at = '2026-12-20T01:00:00.000Z'; }],
    ['验证缺口', r => { r.payload.verification.gaps.push({code: 'unknown'}); }],
    ['未验证 CI', r => { r.payload.verification.ci_status = 'unknown'; }],
    ['未验证发布', r => { r.payload.verification.status = 'unknown'; }],
  ])('即使重新摘要也拒绝%s', async (_, mutate) => {
    const row = fixture('xian-m4');
    mutate(row.release, row.observation);
    await expect(read(fixture('mmv'), seal(row))).rejects.toThrow();
  });
  it('拒绝被修改的摘要', async () => {
    const a = fixture('mmv'), b = fixture('xian-m4');
    a.release.manifest_sha256 = '0'.repeat(64);
    await expect(read(a, b)).rejects.toThrow();
    b.observation.payload_sha256 = '0'.repeat(64);
    await expect(read(fixture('mmv'), b)).rejects.toThrow();
  });
});
