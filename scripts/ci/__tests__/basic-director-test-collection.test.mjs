import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('必需检查收集并执行两个新增测试域的真实测试', async t => {
  const root = mkdtempSync(join(tmpdir(), 'director-collection-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const put = (path, value) => { const dest = join(root, path); mkdirSync(dirname(dest), {recursive:true}); writeFileSync(dest, value); };
  for (const path of ['scripts/ci/run-basic-check.mjs', 'scripts/ci/ops-checks.mjs', 'scripts/ci/collect-scoped-tests.mjs', 'scripts/dev/check.mjs']) {
    put(path, readFileSync(resolve(path)));
  }
  put('scripts/ci/__tests__/basic-fixture.test.mjs', '');
  put('scripts/dev/__tests__/fixture.test.mjs', '');
  put('scripts/dev/hooks/__tests__/fixture.test.sh', '');
  const ci = 'scripts/ci/__tests__/director-ci/nested/failing.test.mjs';
  const tree = 'scripts/dev/__tests__/worktree/nested/failing.test.mjs';
  for (const path of [ci, tree]) put(path, "import test from 'node:test'; test('fixture', () => { throw Error('collected'); });\n");
  const { commandsFor } = await import(pathToFileURL(join(root, 'scripts/ci/run-basic-check.mjs')).href);
  const nodeTests = commandsFor('scripts').find(step => step.command === 'node' && step.args[0] === '--test');
  assert.ok(nodeTests.args.includes(ci));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const log = join(root, 'commands.log');
  for (const name of ['node', 'npx', 'bash']) {
    const path = join(bin, name); writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$COLLECTION_LOG"\n'); chmodSync(path, 0o755);
  }
  const check = spawnSync(process.execPath, [join(root, 'scripts/dev/check.mjs')], {cwd:root, env:{...process.env, PATH:`${bin}:${process.env.PATH}`, COLLECTION_LOG:log}, encoding:'utf8'});
  assert.equal(check.status, 0, check.stderr);
  assert.ok(readFileSync(log, 'utf8').includes(tree));
  for (const path of [ci, tree]) {
    const env = {...process.env}; delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', path], {cwd:root, env, encoding:'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stdout, /collected/);
  }
});
