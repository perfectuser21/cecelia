import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runDirectCli } from './poteto-qa-direct-driver.mjs';

const image = process.env.POTETO_DIRECT_TEST_IMAGE || 'sha256:' + 'a'.repeat(64);
const operation = { entry: 'cli.mjs', args: ['$(echo injected)', '--help'], stdin: '中文\n' };

it('拒绝非固定镜像、非完整提交和非仓内入口', async () => {
  const request = { repoDir: tmpdir(), image, revision: '1'.repeat(40), operation };
  for (const changes of [{ image: 'node:latest' }, { revision: 'main' },
    { operation: { ...operation, entry: '../cli.mjs' } }, { operation: { ...operation, entry: '/cli.mjs' } }]) {
    await expect(runDirectCli({ ...request, ...changes })).rejects.toThrow('direct_cli_invalid_request');
  }
});

it('按提交解析普通文件，拒绝候选符号链接和未跟踪入口', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'direct-cli-'));
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'cli');
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q');
    symlinkSync('/tmp/input', join(repoDir, 'link.mjs'));
    writeFileSync(join(repoDir, operation.entry), `
      import fs from 'node:fs';
      console.log(JSON.stringify([process.getuid(), process.argv.slice(2), fs.readFileSync(0, 'utf8')]));
    `);
    const revision = commit();
    const run = entry => runDirectCli({ repoDir, image, revision, operation: { ...operation, entry } });
    for (const entry of ['link.mjs', 'missing.js']) {
      await expect(run(entry)).rejects.toThrow('direct_cli_entry_unavailable');
    }
    if (process.env.POTETO_DIRECT_TEST_IMAGE) {
      writeFileSync(join(repoDir, operation.entry), 'console.error("wrong input"); process.exitCode=2;');
      const head = commit();
      await expect(run(operation.entry)).resolves.toEqual({
        code: 0, stdout: JSON.stringify([65534, operation.args, operation.stdin]) + '\n', stderr: '',
      });
      await expect(runDirectCli({ repoDir, image, revision: head, operation })).resolves.toEqual({
        code: 2, stdout: '', stderr: 'wrong input\n',
      });
      writeFileSync(join(repoDir, operation.entry), 'process.stdout.write("a".repeat(65537))');
      await expect(runDirectCli({ repoDir, image, revision: commit(), operation })).rejects.toThrow();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
}, 90000);

it('独立验收者可在隔离端调用实际模块，仓库输入不得注入宿主命令', async () => {
  const { prepareDirectCli } = await import('./poteto-qa-direct-driver.mjs');
  const { execFile } = await import('node:child_process');
  const repoDir = mkdtempSync(join(tmpdir(), 'direct-module-'));
  const cwd = mkdtempSync(join(tmpdir(), 'direct-extract-'));
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    writeFileSync(join(repoDir, 'api.mjs'), `
      import { pathToFileURL } from 'node:url';
      export const result = value => value.toUpperCase();
      if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
        console.log('CLI', process.argv[2]);
      }
    `);
    git('add', '.');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'api');
    const request = { repoDir, revision: git('rev-parse', 'HEAD'), image,
      operation: { ...operation, entry: 'api.mjs', evaluate: 'console.log(target.result(process.argv[2]))' } };
    const invoke = async evaluate => {
      const plan = await prepareDirectCli({ ...request, operation: { ...request.operation, evaluate } }, process.execPath);
      return new Promise((resolve, reject) => {
        const child = execFile('/bin/sh', plan.argv, { cwd }, (err, out) => err ? reject(err) : resolve(out));
        plan.writeArchive(child.stdin).catch(reject);
      });
    };
    expect(await invoke()).toBe('CLI $(echo injected)\n');
    expect(await invoke(request.operation.evaluate)).toBe('$(ECHO INJECTED)\n');
    request.operation.evaluate = ' '.repeat(32769);
    await expect(prepareDirectCli(request)).rejects.toThrow('direct_cli_invalid_request');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
