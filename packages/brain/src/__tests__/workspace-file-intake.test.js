import { expect, it, vi } from 'vitest';
import pool from '../db.js';
import { parseAndCreate, parseIntent } from '../intent.js';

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

it.each(['等我拍板后动手', '暂不执行', '然后改登录页', '只分析原因'])(
  'Workspace 指令附带「%s」时不自动选择业务文件', async suffix => {
    const parsed = await parseIntent(input.replace('的页面标题为订单管理', ' ' + suffix));
    expect(parsed.codingRequest).not.toHaveProperty('file');
  },
);

it.each([
  ['不用等我确认', true],
  ['不用等我确认，但必须经过我同意后再动手', false],
  ['不用等我确认，但要我批准后再修改', false],
  ['不用等我确认，但要获得我的许可', false],
  ['无需等待我同意；但 需 我们 确认 后才能改', false],
  ['不 用 等 我 确 认，但不是不用我批准', false],
  ['先取得用户许可，不用等我确认', false],
  ['不用等我确认，但要等 我 点头', false],
  ['不用等我确认，但不能直接修改', false],
  ['不用等我确认，但 不要 修改代码', false],
  ['无需 等 我 确认', true],
  ['不需要我批准', true],
  ['不用我批准', true],
  ['我同意', true],
  ['我已授权，直接执行', true],
  ['我授权你直接执行', true],
  ['我同意修改，直接执行', true],
  ['修复用户确认页面的按钮', true],
  ['不用等我确认，但需先取得用户的许可', false],
  ['不用等我确认，但由我同意后才能改', false],
  ['不需要先问我', true],
  ['不用先跟我确认', true],
  ['先等我确认再动手', false],
  ['不用等我确认，但未经我同意不得修改', false],
  ['不要等我批准', true],
  ['无需等待我同意', true],
  ['不需要等我确认', true],
  ['等我确认', false],
  ['请先跟我确认，再开始修改', false],
  ['先问我再动手', false],
  ['必须经我同意后再修改', false],
  ['先让我看过再改', false],
  ['未经我确认不得修改', false],
  ['等我拍板后动手', false],
  ['不用等我确认，但先问我再动手', false],
  ['等我确认，不用等我批准', false],
  ['不用等我确认，只查不改', false],
  ['不需要等我确认，但不要修改代码', false],
  ['不是不用等我确认', false],
  ['不用等我确认吗？', false],
])('编程请求附带「%s」时正确区分写入意图与等待要求', async (suffix, write) => {
  const message = '修复登录页面的报错，' + suffix;
  pool.query.mockResolvedValueOnce({ rows: [
    { scope_key: repo, repo, adapter_config: { source_repo: 'perfectuser21/' + repo } },
  ] });
  const result = await parseAndCreate(message, {
    repoHint: repo, mapScope: ['orders'], createTasks: false, createProject: false,
  });
  expect(result.codingIntake).toMatchObject({
    status: write ? 'ready' : 'read_only',
    missingContext: write ? [] : ['write_authorization'],
    originalInput: message,
  });
  expect(result.created.tasks).toEqual([]);
});

it.each([
  ['修复需要用户授权的登录页面报错', true],
  ['修复用户不能修改头像的接口报错', true],
  ['修复用户授权后才能修改的接口报错', true],
  ['修复登录页面报错，但需要用户授权', false],
  ['修复登录页面报错，未经用户同意不得修改', false],
  ['修复登录页面报错，不能直接修改', false],
  ['修复需要用户授权的登录页面报错，等我确认', false],
])('区分功能描述与开工限制：%s', async (message, write) => {
  const parsed = await parseIntent(message);
  expect(parsed.codingRequest?.write).toBe(write);
});
