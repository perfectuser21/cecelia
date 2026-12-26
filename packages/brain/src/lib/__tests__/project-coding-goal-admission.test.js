import { describe, expect, it, vi } from 'vitest';
import { projectCodingGoalAdmission } from '../project-coding-goal-admission.js';

const project = {
  id: '00000000-0000-4000-8000-000000000001',
  area_id: '00000000-0000-4000-8000-000000000002',
  name: '项目',
};
const fact = {
  scope_key: 'repository-scope-is-not-the-map-node',
  repo: 'cecelia',
  source_repo: 'perfectuser21/cecelia',
  managed_coding_repo: 'perfectuser21/cecelia',
  aliases: ['perfectuser21/cecelia'],
};
const grant = { coding: { map_node: 'director' } };

describe('项目 coding 开发目标准入摘要', () => {
  it('共享 Director 的真实仓选择，并按 grant map_node 核验现役地图', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [{ node_key: 'director' }] }) };

    await expect(projectCodingGoalAdmission(db, project, [fact], grant)).resolves.toEqual({
      allowed: true, blockers: [], pathway: 'brain_codex_dev_pstack', workflow_directory: 'separate',
    });
    expect(db.query.mock.calls[0][1]).toEqual(['cecelia', ['director']]);
  });

  it('现役地图不能解析 grant map_node 时只返回稳定阻因', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [] }) };

    const admission = await projectCodingGoalAdmission(db, {
      ...project, repo_path: 'perfectuser21/private', metadata: { credential: '机密' },
    }, [fact], grant);

    expect(admission).toEqual({
      allowed: false, blockers: ['routing_unavailable'], pathway: 'brain_codex_dev_pstack',
      workflow_directory: 'separate',
    });
    expect(JSON.stringify(admission)).not.toMatch(/perfectuser21|credential|scope_key/);
  });
});
