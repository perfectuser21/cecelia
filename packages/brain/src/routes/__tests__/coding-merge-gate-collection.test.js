import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('默认 Brain 单测配置收集两组合并门禁回归', () => {
  const files = ['coding-merge-gate.test.js', 'coding-merge-gate-independent.test.js'];
  const paths = files.map(name => `src/routes/__tests__/${name}`);
  const env = { ...process.env };
  delete env.SHARD;
  const output = execFileSync(process.execPath, [resolve('node_modules/vitest/vitest.mjs'), 'list', ...paths, '--shard=1/1', '--json'], {
    cwd: resolve('.'), env, encoding: 'utf8', timeout: 30000,
  });
  const tests = JSON.parse(output);
  expect(new Set(tests.map(test => basename(test.file)))).toEqual(new Set(files));
  // Vitest 5 的 list 以每个 it.each 声明计数；运行时仍展开全部参数。
  expect(tests.length).toBeGreaterThanOrEqual(48);
});
