import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDirectCli } from './poteto-qa-direct-driver.mjs';

const image = execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', process.argv[2]], { encoding: 'utf8' }).trim();
const repoDir = mkdtempSync(join(tmpdir(), 'cli-runtime-'));
const git = (...args) => execFileSync('git', ['-C', repoDir, '-c', 'user.name=Fixture',
  '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();

try {
  git('init', '-q', '-b', 'cp-12230852-cli-fixture');
  const operation = { entry: 'product.cjs', args: ['7'], stdin: '3' };
  const run = revision => runDirectCli({ repoDir, image, revision, operation });
  const commit = code => {
    writeFileSync(join(repoDir, operation.entry), code);
    git('add', operation.entry);
    return git('commit-tree', git('write-tree'), '-m', 'test: 隔离计算入口');
  };
  const input = "const n = Number(require('node:fs').readFileSync(0, 'utf8'));";
  const base = commit(input + 'console.log(process.argv[2] + n); process.exitCode = 1;');
  const head = commit(input + 'console.log(Number(process.argv[2]) + n);');
  assert.deepEqual(await run(base), { code: 1, stdout: '73\n', stderr: '' });
  assert.deepEqual(await run(head), { code: 0, stdout: '10\n', stderr: '' });
  for (const source of ["require('./missing.cjs')", 'module.exports = ;', "throw Error('初始化失败')"]) {
    const failed = await run(commit(source));
    assert.notEqual(failed.code, 0);
    assert.ok(failed.stderr);
  }
} finally {
  rmSync(repoDir, { recursive: true, force: true });
}
