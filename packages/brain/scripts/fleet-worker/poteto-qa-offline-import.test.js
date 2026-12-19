import { mkdtempSync, cpSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.each([
  ['无依赖导入作者', 'qa-author-archive-example.cjs'],
  ['分页读取后页', 'qa-author-pagination-example.cjs'],
  ['拒绝不完整输入', 'qa-author-rejection-example.cjs'],
  ['CLI 读取后页', 'qa-author-cli-preload.cjs'],
  ['CLI 拒绝文件数漂移', 'qa-author-cli-preload.cjs', 'count-drift'],
  ['CLI 固定提交入口源码', 'qa-author-cli-preload.cjs', 'source'],
  ['CLI 拒绝同长度替换', 'qa-author-cli-preload.cjs', 'corrupted'],
  ['CLI 拒绝缺行补丁', 'qa-author-cli-preload.cjs', 'short-patch'],
  ['CLI 字节预算', 'qa-author-cli-preload.cjs', 'budget'],
])('%s', (_title, fixtureName, mode) => {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'qa-offline-'));
  const worker = 'packages/brain/scripts/fleet-worker';
  const lib = 'packages/brain/src/lib';
  try {
    const archive = spawnSync('git', ['archive', 'HEAD', 'packages/brain/package.json', 'packages/brain/scripts', lib,
      'packages/brain/src/f1-authority-evidence/evidence.js',
      'packages/brain/src/routes/__tests__/helpers/coding-pathway-receipt.js'],
      { cwd: root, maxBuffer: 128 * 1024 * 1024 });
    expect(archive.status, String(archive.stderr)).toBe(0);
    const unpack = spawnSync('tar', ['-xf', '-', '-C', scratch], { input: archive.stdout });
    expect(unpack.status, String(unpack.stderr)).toBe(0);
    // 同时覆盖未提交的候选源码。
    for (const name of ['toonflow-preparation.js', 'toonflow-link-review.js']) {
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
      if (['count-drift','corrupted','short-patch'].includes(mode)) {
        expect(result.status, result.stderr).toBe(mode === 'count-drift' ? 81 : 82);
        expect(result.stdout.trim()).toBe('PAGES:[1,2]');
      } else {
        // 80 是模型桩哨兵，不代表签发通过。
        expect(result.status, result.stderr).toBe(80);
        const [observation, pages] = result.stdout.trim().split('\n');
        expect(observation.startsWith('OBS:')).toBe(true);
        if (mode === 'budget') {
          expect(JSON.parse(observation.slice(4))).toEqual({found:true,count:102,sourceFirst:true,
            sourceComplete:true,heavyTruncated:true,validUtf8:true,allFlags:true,
            maxBytes:16384,totalBytes:256000,emptyTruncated:true});
        } else if (mode === 'source') {
          expect(JSON.parse(observation.slice(4))).toEqual({found:true,count:101,entry:'export function readState(){return "ready"}'});
        } else expect(JSON.parse(observation.slice(4))).toEqual({found:true,count:101});
        expect(pages).toBe('PAGES:[1,2]');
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
