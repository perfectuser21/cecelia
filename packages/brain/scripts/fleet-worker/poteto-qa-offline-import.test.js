import { mkdtempSync, cpSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.each([
  ['无依赖归档可以导入实际独立作者入口', 'qa-author-archive-example.cjs'],
  ['隔离未使用依赖后，后页源码进入作者上下文', 'qa-author-pagination-example.cjs'],
  ['隔离未使用依赖后，超限、缺页和不可读补丁被拒绝', 'qa-author-rejection-example.cjs'],
  ['隔离外部边界后，CLI 启动作者并读到后页源码', 'qa-author-cli-preload.cjs'],
  ['分页时文件数改变，CLI 在调用模型前拒绝', 'qa-author-cli-preload.cjs', 'count-drift'],
])('%s', (_title, fixtureName, mode) => {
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
    const cli = fixtureName === 'qa-author-cli-preload.cjs';
    const cliRoot = realpathSync(scratch);
    const args = cli ? ['--require', fixture, join(cliRoot, worker, 'poteto-qa-launch.mjs'),
      join(cliRoot, 'fixture/profile.json'), join(cliRoot, 'fixture/pin.json')] : [fixture];
    const result = spawnSync(process.execPath, args, {
      cwd: scratch, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: scratch, LANG: 'C.UTF-8',
        QA_CLI_FIXTURE_MODE: mode ?? 'normal' },
    });
    if (cli) {
      expect(result.stderr).toContain('poteto_qa_not_verified');
      if (mode === 'count-drift') {
        expect(result.status, result.stderr).toBe(81);
        expect(result.stdout.trim()).toBe('PAGES:[1,2]');
      } else {
        // 模型桩在收到上下文后故意终止；80 仅是该测试哨兵，绝非签发通过。
        expect(result.status, result.stderr).toBe(80);
        expect(result.stdout.trim().split('\n')).toEqual(['OBS:{"found":true,"count":101}', 'PAGES:[1,2]']);
      }
    } else if (fixtureName === 'qa-author-rejection-example.cjs') {
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(['oversized', 'missing-page', 'missing-patch']
        .map(mode => ({ mode, code: 82, modelCalls: 0 })));
    } else {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('pass');
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
