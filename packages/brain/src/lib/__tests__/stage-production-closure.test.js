import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { retainedProductionClosure } from '../stage-production-closure.js';

it('真实 Git 后继仅变版本时可复验，真实回退仍在祖先链也拒绝', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-stage-reverted-'));
  const git = (...args) => execFileSync('git', [
    '-C', root, '-c', 'user.name=Stage Fixture', '-c', 'user.email=stage@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { encoding: 'utf8' }).trim();
  const runtime = 'packages/brain/src/fixture.js', pkg = 'packages/brain/package.json';
  const write = (name, data) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  const commit = message => {
    git('add', '--all');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q', '-b', 'main');
    write(runtime, 'export const observed = false;\n');
    write(pkg, '{"version":"1.445.506","dependencies":{"marked":"16.4.2"}}\n');
    commit('基线');
    write(runtime, 'export const observed = true;\n');
    const merged = commit('原候选正式进入 main');
    write(pkg, '{"version":"1.445.507","dependencies":{"marked":"16.4.2"}}\n');
    const release = commit('正式后继只同步版本');
    const closure = revision => retainedProductionClosure({
      status: 'ahead', base_commit: { sha: merged }, merge_base_commit: { sha: git('merge-base', merged, revision) },
      ahead_by: Number(git('rev-list', '--count', `${merged}..${revision}`)), behind_by: 0,
      files: git('diff', '--name-status', merged, revision).split('\n').map(line => {
        const [status, filename] = line.split('\t');
        return { status: status === 'M' ? 'modified' : status, filename };
      }),
    }, merged, async filename => [git('show', `${merged}:${filename}`), git('show', `${revision}:${filename}`)]);
    await expect(closure(release)).resolves.toBe(true);
    write(pkg, '{"version":"1.445.508","dependencies":{"marked":"16.4.1"}}\n');
    await expect(closure(commit('包文件内切换真实依赖'))).resolves.toBe(false);
    git('revert', '--no-edit', merged);
    const reverted = git('rev-parse', 'HEAD');
    expect(git('merge-base', merged, reverted)).toBe(merged);
    await expect(closure(reverted)).resolves.toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
