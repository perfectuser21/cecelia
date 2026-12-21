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
    const closure = (revision, readOriginal) => retainedProductionClosure({
      status: 'ahead', base_commit: { sha: merged }, merge_base_commit: { sha: git('merge-base', merged, revision) },
      ahead_by: Number(git('rev-list', '--count', `${merged}..${revision}`)), behind_by: 0,
      files: git('diff', '--name-status', merged, revision).split('\n').map(line => {
        const [status, filename] = line.split('\t');
        return { status: ({ M: 'modified', A: 'added' })[status], filename };
      }),
    }, merged, async filename => [git('show', `${merged}:${filename}`), git('show', `${revision}:${filename}`)], readOriginal);
    await expect(closure(release)).resolves.toBe(true);
    const original = async () => [{ filename: runtime, status: 'modified' }];
    write('packages/brain/src/other.js', 'export const another = true;\n');
    const independent = commit('独立功能后继');
    await expect(closure(independent)).resolves.toBe(false);
    await expect(closure(independent, original)).resolves.toBe(true);
    write(pkg, '{"version":"1.445.508","dependencies":{"marked":"16.4.1"}}\n');
    await expect(closure(commit('包文件内切换真实依赖'), original)).resolves.toBe(false);
    git('revert', '--no-edit', 'HEAD');
    git('revert', '--no-edit', merged);
    const reverted = git('rev-parse', 'HEAD');
    expect(git('merge-base', merged, reverted)).toBe(merged);
    await expect(closure(reverted, original)).resolves.toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('后继需完整差异，重命名源或目标交叠均拒绝', async () => {
  const filename = 'a.js', ancestor = 'a'.repeat(40);
  const edited = { status: 'modified', filename };
  const renamed = { status: 'renamed', previous_filename: filename, filename: 'b.js' };
  const many = Array.from({ length: 300 }, (_, index) => ({ ...edited, filename: index + '.js' }));
  const check = (files, original) => retainedProductionClosure({
    status: 'ahead', ahead_by: 1, behind_by: 0, base_commit: { sha: ancestor },
    merge_base_commit: { sha: ancestor }, files,
  }, ancestor, undefined, async () => original);
  for (const [later, before] of [
    [[renamed], [edited]], [[edited], [renamed]], [[edited], [edited]],
    [many, [edited]], [[edited], many], [[edited], []], [[edited], null],
    [[{ status: 'renamed', filename: 'b.js' }], [edited]],
    [[{ status: 'modified', filename: 'package.json' }], [edited]],
    [[{ status: 'unknown', filename: 'b.js' }], [edited]],
  ]) await expect(check(later, before)).resolves.toBe(false);
});
