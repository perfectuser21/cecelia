import { expect, it } from 'vitest';
import { createPotetoQaLedger } from './poteto-qa-ledger.mjs';

const repo = 'perfectuser21/zenithjoy-workspace';
function fixture() {
  const data = {
    metadata: { full_name: repo, default_branch: 'main' },
    ref: { ref: 'refs/heads/main', object: { type: 'commit', sha: 'a'.repeat(40) } },
    pull: { number: 3, state: 'open', merged: false, draft: false,
      base: { ref: 'main', sha: 'a'.repeat(40), repo: { full_name: repo } },
      head: { ref: 'cp-source', sha: 'b'.repeat(40), repo: { full_name: repo } } },
  };
  const ledger = createPotetoQaLedger({ brainUrl: 'http://localhost:5221', brainToken: 'test', githubToken: 'test',
    fetchFn: async url => ({ ok: true, json: async () => structuredClone(
      url.pathname.endsWith('/pulls/3') ? data.pull : url.pathname.endsWith('/git/ref/heads/main') ? data.ref : data.metadata) }),
  });
  return { data, read: () => ledger.readPullRequest(repo, 3) };
}

it('Workspace 实时候选保留仓库、基线分支与实际来源分支', async () => {
  const { read } = fixture();
  await expect(read()).resolves.toMatchObject({ repo, pr: 3, base_ref: 'refs/heads/main', head_ref: 'cp-source' });
});

it.each([
  ['变为草稿', d => { d.pull.draft = true; }],
  ['默认分支变化', d => { d.metadata.default_branch = 'other'; }],
  ['默认分支头变化', d => { d.ref.object.sha = 'c'.repeat(40); }],
  ['仓库变化', d => { d.metadata.full_name = 'other/repo'; }],
  ['引用无效', d => { d.ref.ref = 'refs/heads/other'; }],
])('Workspace 候选从有效状态%s后再次读取拒绝', async (_label, mutate) => {
  const { data, read } = fixture();
  expect(await read()).not.toBeNull();
  mutate(data);
  expect(await read()).toBeNull();
});
