import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

vi.mock('node:os', async importOriginal => {
  const osModule = await importOriginal();
  return { ...osModule, default: { ...osModule.default, homedir: vi.fn(osModule.default.homedir) } };
});

const require = createRequire(import.meta.url);
const { in_scope: comparison } = require('../../__tests__/fixtures/canvas-batch-git-comparisons.json');

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => vi.unstubAllEnvs());

it('普通仓库的认领判定不读取策略文件、不探测凭据目录，也不查询 Canvas 登记', async () => {
  const { assertCanvasClaim } = await import('../canvas-batch-source.js');
  const db = { query: vi.fn() };
  const task = { id: 'ordinary-task', payload: { repo: 'perfectuser21/cecelia' } };

  await expect(assertCanvasClaim(db, task, 'action')).resolves.toBeUndefined();
  expect(db.query).not.toHaveBeenCalled();
  expect(readFileSync.mock.calls.filter(([path]) => String(path).endsWith('/canvas-batch-source-policy.json')))
    .toEqual([]);
  expect(os.homedir).not.toHaveBeenCalled();
});

it('无效 Canvas 比较不探测凭据目录，有效比较使用既有 GitHub 鉴权', async () => {
  vi.stubEnv('GITHUB_TOKEN', 'canvas-test-token');
  const { readCanvasDiffPaths } = await import('../canvas-batch-source-diff.js');
  const fetchFn = vi.fn(async () => ({ ok: true, json: async () => comparison.response }));

  await expect(readCanvasDiffPaths(comparison.response.base_commit.sha, { fetchFn }))
    .rejects.toMatchObject({ code: 'canvas_diff_head_invalid' });
  expect(os.homedir).not.toHaveBeenCalled();
  expect(fetchFn).not.toHaveBeenCalled();

  await expect(readCanvasDiffPaths(comparison.head, { fetchFn }))
    .resolves.toEqual(['packages/nodes/mashupNode/src/mashupBatch.ts']);
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(fetchFn).toHaveBeenCalledWith(
    `https://api.github.com/repos/perfectuser21/zenithjoy-toonflow/compare/${comparison.response.base_commit.sha}...${comparison.head}?per_page=100`,
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer canvas-test-token' }) }),
  );
});
