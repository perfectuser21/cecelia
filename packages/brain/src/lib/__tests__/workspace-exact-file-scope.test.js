import { describe, expect, it, vi } from 'vitest';
import { locateWorkspaceFileScope } from '../workspace-exact-file-scope.js';

const workspace = 'zenithjoy-workspace';
const binding = {
  scope_key: workspace,
  node_key: 'f1_dev_loop',
  manifest_version_id: '59ab0e44-4a42-4f07-a768-2a924bc6ffe3',
  projection_run_id: '841ee620-4068-41dd-857b-7433725c8275',
};
const clientFor = (...rows) => ({ query: vi.fn().mockResolvedValue({ rows }) });

describe('Workspace 精确文件归属', () => {
  it('只从调用方事务查询一个已发布的精确文件节点', async () => {
    const client = clientFor(binding);
    await expect(locateWorkspaceFileScope(client, 'perfectuser21/' + workspace, 'AGENTS.md'))
      .resolves.toEqual(binding);
    expect(client.query).toHaveBeenCalledTimes(1);
    const [sql, args] = client.query.mock.calls[0];
    expect(args).toEqual([workspace, 'AGENTS.md']);
    expect(sql).toContain("manifest.status = 'active'");
    expect(sql).toContain("projection.status = 'active'");
    expect(sql).toContain("node.attributes->'exact_paths'");
    expect(sql).toContain('FOR SHARE OF mapping, projection, manifest, node');
  });

  it('没有映射或存在两个相同精确映射时拒绝推断', async () => {
    await expect(locateWorkspaceFileScope(clientFor(), workspace, 'AGENTS.md')).resolves.toBeNull();
    const client = clientFor(binding, { ...binding, node_key: 'another_owner' });
    await expect(locateWorkspaceFileScope(client, workspace, 'AGENTS.md')).resolves.toBeNull();
  });

  it.each([
    ['cecelia', 'AGENTS.md'],
    ['other/zenithjoy-workspace', 'AGENTS.md'],
    [workspace, '../AGENTS.md'],
    [workspace, 'docs/../AGENTS.md'],
    [workspace, '/AGENTS.md'],
    [workspace, './AGENTS.md'],
    [workspace, 'docs//AGENTS.md'],
    [workspace, 'AGENTS.md\n'],
    [workspace, 'docs\\AGENTS.md'],
  ])('拒绝其它仓库或非规范路径 %s %s', async (repo, file) => {
    const client = clientFor(binding);
    await expect(locateWorkspaceFileScope(client, repo, file)).resolves.toBeNull();
    expect(client.query).not.toHaveBeenCalled();
  });

  it('查询失败由外层事务处理，定位器不自行提交', async () => {
    const error = new Error('database unavailable');
    const client = { query: vi.fn().mockRejectedValue(error) };
    await expect(locateWorkspaceFileScope(client, workspace, 'AGENTS.md')).rejects.toBe(error);
    expect(client.query).toHaveBeenCalledTimes(1);
  });
});
