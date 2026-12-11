import { mkdtempSync, cpSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.each([
  ['无依赖归档可以导入实际独立作者入口', 'qa-author-archive-example.cjs'],
  ['隔离未使用依赖后，后页源码进入作者上下文', 'qa-author-pagination-example.cjs'],
  ['隔离未使用依赖后，超限、缺页和不可读补丁被拒绝', 'qa-author-rejection-example.cjs'],
])('%s', (_title, fixtureName) => {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'qa-offline-'));
  const worker = 'packages/brain/scripts/fleet-worker';
  const lib = 'packages/brain/src/lib';
  try {
    const archive = spawnSync('git', ['archive', 'HEAD', 'packages/brain/package.json', 'packages/brain/scripts', lib],
      { cwd: root, maxBuffer: 128 * 1024 * 1024 });
    expect(archive.status, String(archive.stderr)).toBe(0);
    const unpack = spawnSync('tar', ['-xf', '-', '-C', scratch], { input: archive.stdout });
    expect(unpack.status, String(unpack.stderr)).toBe(0);
    // 覆盖工作树中的候选文件，测试未提交和 CI 已提交的代码采用同一入口。
    for (const name of ['toonflow-preparation.js', 'toonflow-link-review.js', 'toonflow-link-labels.js']) {
      const source = join(root, lib, name);
      if (existsSync(source)) cpSync(source, join(scratch, lib, name));
    }
    expect(existsSync(join(scratch, 'node_modules'))).toBe(false);
    const fixture = join(root, worker, 'fixtures', fixtureName);
    const result = spawnSync(process.execPath, [fixture], {
      cwd: scratch, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: scratch, LANG: 'C.UTF-8' },
    });
    expect(result.status, result.stderr).toBe(0);
    if (fixtureName === 'qa-author-rejection-example.cjs') {
      expect(JSON.parse(result.stdout)).toEqual(['oversized', 'missing-page', 'missing-patch']
        .map(mode => ({ mode, code: 82, modelCalls: 0 })));
    } else expect(result.stdout.trim()).toBe('pass');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
