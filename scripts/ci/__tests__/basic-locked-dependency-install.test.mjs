import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const yaml = createRequire(import.meta.url)('js-yaml');
const workflow = yaml.load(readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const install = workflow.jobs.checks.steps.find(({ name }) => name === 'Install locked dependencies');
const timeout = 'npm error code EIDLETIMEOUT\nnpm error Idle timeout reached for host `registry.npmjs.org:443`';

function execute(t, { first = '', second = '', loggingFails = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'locked-npm-ci-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const calls = join(directory, 'calls');
  const mock = `#!/usr/bin/env bash
if [[ -e "$NPM_TEST_CALLS" ]]; then output=$NPM_TEST_SECOND; else output=$NPM_TEST_FIRST; fi
printf '%s\\n' "$*" >> "$NPM_TEST_CALLS"
[[ -z "$output" ]] && exit 0
printf '%s\\n' "$output" >&2
exit 42
`;
  writeFileSync(join(directory, 'npm'), mock, { mode: 0o700 });
  if (loggingFails) {
    writeFileSync(join(directory, 'tee'), '#!/usr/bin/env bash\ncat > "$1"\nexit 43\n', { mode: 0o700 });
  }
  const step = join(directory, 'install.sh');
  writeFileSync(step, install.run + '\n');
  const [shell, ...args] = (install.shell ?? 'bash -e {0}').split(' ');
  const result = spawnSync(shell, args.map(arg => arg === '{0}' ? step : arg), {
    cwd: new URL('../../../', import.meta.url),
    env: { ...process.env, PATH: `${directory}:${process.env.PATH}`,
      NPM_TEST_CALLS: calls, NPM_TEST_FIRST: first, NPM_TEST_SECOND: second },
    encoding: 'utf8',
  });
  return { status: result.status, calls: readFileSync(calls, 'utf8').trim().split('\n') };
}

const command = 'ci --ignore-scripts --no-audit --no-fund';

test('同一 CI 的 npm registry 空闲超时只重试一次', t => {
  assert.deepEqual(execute(t, { first: timeout }), { status: 0, calls: [command, command] });
  assert.deepEqual(execute(t, { first: timeout, second: timeout }), { status: 42, calls: [command, command] });
});

test('正常安装和锁文件错误均只执行一次', t => {
  assert.deepEqual(execute(t), { status: 0, calls: [command] });
  assert.deepEqual(execute(t, { first: 'npm error code EUSAGE' }), { status: 42, calls: [command] });
});

test('其他主机的空闲超时不触发 registry 重试', t => {
  assert.deepEqual(execute(t, { first: timeout.replace('registry.npmjs.org', 'cache.other.invalid') }),
    { status: 42, calls: [command] });
});

test('记录安装日志失败时退出，不根据不可信日志重试', t => {
  assert.deepEqual(execute(t, { first: timeout, loggingFails: true }), { status: 43, calls: [command] });
});
