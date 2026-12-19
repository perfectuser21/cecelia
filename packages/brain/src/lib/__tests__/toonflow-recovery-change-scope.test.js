import { describe, expect, it, vi } from 'vitest';
import { verifyToonflowRecoveryChangeScope } from '../toonflow-recovery-change-scope.js';

const object = n => n.toString(16).padStart(40, '0');
const repo = 'perfectuser21/zenithjoy-toonflow';
const path = 'CONTRIBUTING.md';
const blob = (path, hash, mode = '100644') => ({ path, type: 'blob', mode, sha: object(hash) });

function fixture() {
  const identity = { status: 'identity_verified', repo, old_base: object(1), old_head: object(2), base: object(3), head: object(4) };
  const trees = [
    [blob(path, 10), blob('other.md', 20)],
    [blob(path, 11), blob('other.md', 20)],
    [blob(path, 10), blob('other.md', 21)],
    [blob(path, 11), blob('other.md', 21)],
  ].map((tree, index) => ({ tree, sha: object(index + 5), truncated: false }));
  const readGitHub = vi.fn(async requested => {
    for (let index = 0; index < trees.length; index++) {
      const commit = object(index + 1);
      if (requested === `/repos/${repo}/git/commits/${commit}`) {
        return { sha: commit, tree: { sha: object(index + 5) } };
      }
      if (requested === `/repos/${repo}/git/trees/${object(index + 5)}?recursive=1`) return trees[index];
    }
    throw Error('wrong scope');
  });
  return { identity, trees, readGitHub, verify: () => verifyToonflowRecoveryChangeScope(identity, { readGitHub }) };
}

describe('Toonflow 只读比较恢复候选', () => {
  it('相同前后 blob 和 mode，允许未触及路径在新 master 漂移', async () => {
    const f = fixture();
    await expect(f.verify()).resolves.toEqual({ status: 'change_scope_verified', identity: f.identity, paths: [path] });
    expect(f.readGitHub).toHaveBeenCalledTimes(8);
  });

  it('新增、删除、重命名按各路径的完整前后对象比较', async () => {
    const f = fixture();
    f.trees[1].tree[0] = blob('renamed.md', 10);
    f.trees[3].tree[0] = blob('renamed.md', 10);
    await expect(f.verify()).resolves.toMatchObject({ status: 'change_scope_verified', paths: [path, 'renamed.md'] });
  });

  it.each([
    ['同路径底层漂移', f => { f.trees[2].tree[0] = blob(path, 99); }],
    ['同路径替换结果', f => { f.trees[3].tree[0] = blob(path, 99); }],
    ['模式被改变', f => { f.trees[3].tree[0].mode = '100755'; }],
    ['夹带其他文件', f => { f.trees[3].tree[1] = blob('other.md', 22); }],
    ['原改动消失', f => { f.trees[3].tree[0] = blob(path, 10); }],
    ['原候选为空', f => { f.trees[1].tree[0] = blob(path, 10); }],
  ])('拒绝%s', async (_title, edit) => {
    const f = fixture(); edit(f);
    await expect(f.verify()).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_CHANGE_SCOPE_MISMATCH' });
  });

  it.each([
    ['截断快照', f => { f.trees[3].truncated = true; }],
    ['错误树 SHA', f => { f.trees[3].sha = object(23); }],
    ['重复路径', f => { f.trees[3].tree.push(blob(path, 11)); }],
    ['无效模式', f => { f.trees[3].tree[0].mode = '100664'; }],
    ['无效路径', f => { f.trees[3].tree.push(blob('../outside', 31)); }],
    ['GitHub 不可用', f => { f.readGitHub.mockRejectedValue(Error('unavailable')); }],
  ])('拒绝%s', async (_title, edit) => {
    const f = fixture(); edit(f);
    await expect(f.verify()).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_CHANGE_SCOPE_UNAVAILABLE' });
  });

  it('身份未验证或错仓不访问 GitHub', async () => {
    const f = fixture();
    f.identity.repo = 'perfectuser21/cecelia';
    await expect(f.verify()).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_IDENTITY_REQUIRED' });
    expect(f.readGitHub).not.toHaveBeenCalled();
  });
});
