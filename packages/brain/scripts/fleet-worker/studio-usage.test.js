import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import usage from './studio-usage.cjs';
const { scanUsage } = usage;

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'studio-'));
  t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const worktrees = join(dataRoot, 'worktrees');
  const runtime = join(root, 'runtime');
  const state = join(dataRoot, 'state');
  for (const dir of [worktrees, runtime, state]) fs.mkdirSync(dir, { recursive: true });
  function put(file, body = Buffer.alloc(16384, 9)) {
    fs.writeFileSync(file, body);
    return fs.statSync(file).blocks * 512;
  }
  function attempt(provider, worker_id = 'us-mac-m4') {
    const attempt_id = randomUUID();
    const run_id = randomUUID();
    const tree = join(worktrees, attempt_id);
    const run = join(runtime, attempt_id);
    fs.mkdirSync(tree);
    fs.mkdirSync(run);
    const workspace = { path: tree, admin_path: join(worktrees, '.admin', attempt_id + '.git'), owner: { attempt_id, run_id } };
    const record = put(join(state, attempt_id + '.json'), JSON.stringify({
      worker_id, provider, attempt_id, run_id, workspace,
    }));
    return { tree, run, record };
  }
  return { root, put, attempt, roots: { dataRoot, worktrees, runtime } };
}

test('按真实执行记录合计跨目录分配块，硬链接共享一次，软链接不跟随', t => {
  const { root, put, attempt, roots } = fixture(t);
  const a = attempt('codex'), b = attempt('codex'), c = attempt('grok');
  const codex = put(join(a.tree, 'private')) + put(join(b.run, 'private'));
  const grok = put(join(c.tree, 'private'));
  const shared = put(join(a.run, 'shared'));
  fs.linkSync(join(a.run, 'shared'), join(c.tree, 'shared'));
  put(join(root, 'private'));
  fs.symlinkSync(root, join(b.tree, 'link'));
  assert.deepEqual(scanUsage(roots), {
    agents: [{ agent: 'codex', bytes: codex }, { agent: 'grok', bytes: grok }],
    unknownBytes: shared + a.record + b.record + c.record, partial: false,
  });
});

test('异机、无提供方、未知提供方、无记录一律不猜，重复根不累加', t => {
  const { put, attempt, roots } = fixture(t);
  let unknownBytes = put(join(roots.worktrees, 'codex'));
  for (const a of [attempt('codex', 'other'), attempt(undefined), attempt('/private/team6')]) {
    unknownBytes += a.record + put(join(a.tree, 'private'));
  }
  assert.deepEqual(scanUsage({ ...roots, runtime: roots.worktrees }), {
    agents: [], unknownBytes, partial: false,
  });
});

test('损坏记录和缺失根只影响局部，仍保留可验证的分配块', t => {
  const { put, attempt, roots } = fixture(t);
  const a = attempt('claude');
  const bytes = put(join(a.tree, 'private'));
  const broken = put(join(roots.dataRoot, 'state', randomUUID() + '.json'), 'oops');
  assert.deepEqual(scanUsage({ ...roots, runtime: join(roots.runtime, 'missing') }), {
    agents: [{ agent: 'claude', bytes }], unknownBytes: a.record + broken, partial: true,
  });
});
