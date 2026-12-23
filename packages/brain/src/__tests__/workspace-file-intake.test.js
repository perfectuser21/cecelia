import { expect, it, vi } from 'vitest';
import pool from '../db.js';
import { parseAndCreate } from '../intent.js';

vi.mock('../db.js', () => ({ default: { query: vi.fn() } }));

const repo = 'zenithjoy-workspace';
const file = 'apps/dashboard/src/App.tsx';
const input = '在仓库 perfectuser21/zenithjoy-workspace 修改 apps/dashboard/src/App.tsx 的页面标题为订单管理';

it('Workspace 完整仓名和单一业务文件在预览中返回精确归属证据', async () => {
  pool.query.mockResolvedValueOnce({ rows: [
    { scope_key: repo, repo, adapter_config: { source_repo: 'perfectuser21/' + repo } },
  ] }).mockResolvedValueOnce({ rows: [
    { node_key: 'orders', manifest_version_id: 'manifest', projection_run_id: 'projection' },
  ] });
  const result = await parseAndCreate(input, { createTasks: false, createProject: false });
  expect(result.codingIntake).toMatchObject({ status: 'ready', repo,
    scopeEvidence: { file, nodeKey: 'orders', manifestVersionId: 'manifest', projectionRunId: 'projection' } });
  expect(result.created).toEqual({ project: null, tasks: [] });
});
