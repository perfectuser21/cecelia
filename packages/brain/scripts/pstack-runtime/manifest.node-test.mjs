import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('仅使用发行锁指定的中央提交，升级保留原任务所需的版本并拒绝漂移', async (t) => {
  const { readRelease, nextMirror } = await import('./manifest.mjs');
  const source = mkdtempSync(join(tmpdir(), 'pstack-release-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', env }).trim();
  git('init', '-q');
  mkdirSync(join(source, 'dev'));
  const path = join(source, 'dev/pstack.lock.json');
  const { current } = JSON.parse(readFileSync(new URL('../../src/lib/pstack-releases.json', import.meta.url)));
  writeFileSync(path, JSON.stringify(current));
  git('add', 'dev');
  const revision = git(
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=test@example.com',
    'commit-tree',
    git('write-tree'),
    '-m',
    'fixture',
  );
  const lock = { repository: 'perfectuser21/zenithjoy-skills', revision, profile: 'cecelia' };
  writeFileSync(path, '{}');
  assert.deepEqual(readRelease(source, lock), current);
  assert.throws(() => readRelease(source, { ...lock, revision: 'HEAD' }));
  assert.throws(() => readRelease(source, { ...lock, repository: 'other/skills' }));
  const next = { ...current, revision: 'a'.repeat(40) };
  const upgraded = nextMirror({ current, previous: [] }, next);
  assert.deepEqual(upgraded, { current: next, previous: [current] });
  assert.deepEqual(nextMirror(upgraded, next), upgraded);
  assert.deepEqual(nextMirror(upgraded, current), { current, previous: [next] });
  assert.throws(() =>
    nextMirror(upgraded, { ...current, playbooks: { ...current.playbooks, feature: 'a'.repeat(40) } }),
  );
  const resources = structuredClone(current.resources);
  resources['pstack/skills/poteto-mode/SKILL.md'].size++;
  assert.throws(() => nextMirror(upgraded, { ...current, resources }), /immutable revision/);
  assert.throws(() => nextMirror(upgraded, { ...current, resources: {} }));
  assert.throws(() => nextMirror(upgraded, { ...current, playbooks: { '../bad': 'a'.repeat(40) } }));
});
