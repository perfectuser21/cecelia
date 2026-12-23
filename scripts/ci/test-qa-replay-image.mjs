import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const image = execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', process.argv[2]], {encoding:'utf8'}).trim();
const root = mkdtempSync(join(tmpdir(), 'dual-replay-'));
const cwd = join(root, 'repo');
const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
  {cwd, encoding:'utf8'}).trim();
try {
  mkdirSync(cwd);
  git('init', '-q', '-b', 'cp-12230852-replay');
  const commit = (source, parent) => {
    writeFileSync(join(cwd, 'product.cjs'), source);
    git('add', 'product.cjs');
    return git('commit-tree', git('write-tree'), ...parent, '-m', 'test: 隔离计算入口');
  };
  const base = commit('module.exports = n => n + 1;', []);
  const fixture = join(root, 'fixture.cjs');
  const check = "if (require('./product.cjs')(7) !== 9) process.exit(42);";
  writeFileSync(fixture, check);
  const digest = createHash('sha256').update(check).digest('hex');
  for (const [source, expected] of [
    ['module.exports = n => n + 2;', 'reproduced_change'],
    ["require('./missing.cjs')", 'environment_error'],
  ]) {
    const head = commit(source, ['-p', base]);
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'qa-replay.mjs'), base, head, fixture, digest, image],
      {cwd, encoding:'utf8'});
    const report = JSON.parse(result.stdout);
    assert.equal(report.base_exit, 42);
    assert.equal(report.outcome, expected);
    assert.equal(result.status, expected === 'reproduced_change' ? 0 : 1);
  }
} finally {
  rmSync(root, {recursive:true, force:true});
}
