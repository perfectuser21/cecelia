import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLocalWorkspaceMainVerifier } from '../../../../scripts/ci/fixed-local-git.mjs';
import { verifyWorkspaceMain } from './workspace-main.js';

const previous = 'a'.repeat(40), revision = 'b'.repeat(40);
const comparison = { status: 'ahead', base_commit: { sha: previous }, merge_base_commit: { sha: previous } };
const main = { ref: 'refs/heads/main', object: { type: 'commit', sha: revision } };
const resolveToken = async () => 'fixture';
const response = value => ({ ok: true, json: async () => value });

it('只向 Workspace 查询严格祖先关系，最后核对 main', async () => {
  const fetchFn = vi.fn().mockResolvedValueOnce(response(comparison)).mockResolvedValueOnce(response(main));
  expect(await verifyWorkspaceMain({ previous, revision, repo: 'other' }, { fetchFn, resolveToken })).toBe(true);
  const root = 'https://api.github.com/repos/perfectuser21/zenithjoy-workspace';
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
    `${root}/compare/${previous}...${revision}?per_page=1`, root + '/git/ref/heads/main',
  ]);
  for (const [, options] of fetchFn.mock.calls) {
    expect(options.redirect).toBe('error');
    expect(options.signal).toBeInstanceOf(AbortSignal);
  }
});

it.each([
  ['历史分叉', { ...comparison, status: 'diverged' }, main],
  ['祖先不符', { ...comparison, merge_base_commit: { sha: revision } }, main],
  ['主线移动', comparison, { ...main, object: { type: 'commit', sha: previous } }],
  ['错误引用', comparison, { ...main, ref: 'refs/heads/topic' }],
  ['非提交对象', comparison, { ...main, object: { type: 'tag', sha: revision } }],
])('拒绝%s', async (_, compare, ref) => {
  const fetchFn = vi.fn().mockResolvedValueOnce(response(compare)).mockResolvedValueOnce(response(ref));
  expect(await verifyWorkspaceMain({ previous, revision }, { fetchFn, resolveToken })).toBe(false);
});

it('拒绝同一提交、非固定提交与 GitHub 查询失败', async () => {
  const fetchFn = vi.fn().mockRejectedValue(new Error('timeout'));
  for (const value of [previous, 'main', [revision]]) {
    expect(await verifyWorkspaceMain({ previous, revision: value }, { fetchFn, resolveToken })).toBe(false);
  }
  expect(fetchFn).not.toHaveBeenCalled();
  expect(await verifyWorkspaceMain({ previous, revision }, { fetchFn, resolveToken })).toBe(false);
});

it('本地核验只认 main 的严格祖先，与当前检出分支无关', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-main-'));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  function commit(name) {
    git('commit', '-q', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  }
  try {
    git('init', '-q', '-b', 'main');
    const base = commit('base'), tip = commit('tip');
    git('checkout', '-q', '-b', 'topic', base);
    const topic = commit('topic');
    const verify = createLocalWorkspaceMainVerifier(root);
    expect(await verify({ previous: base, revision: tip })).toBe(true);
    expect(await verify({ previous: topic, revision: tip })).toBe(false);
    expect(await verify({ previous: base, revision: topic })).toBe(false);
    expect(await verify({ previous: tip, revision: tip })).toBe(false);
    expect(await verify({ previous: tip, revision: base })).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
