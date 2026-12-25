import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import yaml from 'js-yaml';

const workflow = yaml.load(readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const { steps } = workflow.jobs.codeql;
const run = { id: 42, run_attempt: 2, repository: { full_name: 'owner/repo' },
  head_repository: { full_name: 'fork/repo' } };

async function execute(responses) {
  const actions = [];
  const waits = [];
  let now = 0;
  let requests = 0;
  const process = { env: {
    GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2',
    GH_TOKEN: 'test-only',
  }};
  for (const step of steps) {
    if (step.uses) {
      actions.push(step.uses);
      continue;
    }
    assert.equal(step.shell, 'node {0}');
    assert.deepEqual(step.env, { GH_TOKEN: '${{ github.token }}' });
    await runInNewContext(step.run, {
      process, AbortSignal, performance: { now: () => now },
      console: { error: message => assert.doesNotMatch(message, /test-only/) },
      setTimeout(resolve, ms) {
        assert.ok(ms > 0 && now + ms <= 300000);
        waits.push(ms);
        now += ms;
        resolve();
      },
      async fetch(url, options) {
        assert.equal(url, 'https://api.github.com/repos/owner/repo/actions/runs/42');
        assert.equal(options.redirect, 'error');
        assert.equal(options.method ?? 'GET', 'GET');
        assert.equal(options.headers.Authorization, 'Bearer test-only');
        assert.ok(options.signal instanceof AbortSignal);
        const response = responses[Math.min(requests++, responses.length - 1)];
        if (requests > 40) throw Error('请求过多');
        if (response instanceof Error) throw response;
        return typeof response === 'number' ? { status: response } : { status: 200, json: async () => response };
      },
    });
    if (process.exitCode) break;
  }
  return { actions, waits, requests, failed: process.exitCode === 1 };
}

const complete = ['actions/checkout@v4', 'github/codeql-action/init@v4', 'github/codeql-action/analyze@v4'];

test('本仓的 fork PR 重跑可读时立即执行完整 CodeQL', async () => {
  assert.deepEqual(await execute([run]), { actions: complete, waits: [], requests: 1, failed: false });
});

test('运行记录连续 404 后恢复才进入 CodeQL', async () => {
  const result = await execute([404, 404, run]);
  assert.equal(result.requests, 3);
  assert.ok(result.waits[1] > result.waits[0]);
  assert.deepEqual(result.actions, complete);
  assert.equal(result.failed, false);
});

test('持续 404 在总预算内失败', async () => {
  const result = await execute([404]);
  assert.ok(result.requests > 2 && result.requests < 40);
  assert.equal(result.failed, true);
  assert.deepEqual(result.actions, ['actions/checkout@v4']);
});

test('拒绝、重定向、异常响应或身份不符立即失败', async () => {
  for (const response of [401, 403, 302, 500, new Error('test-only'), {}, { ...run, id: 43 },
    { ...run, run_attempt: 1 }, { ...run, repository: run.head_repository }]) {
    assert.deepEqual(await execute([response]), {
      actions: ['actions/checkout@v4'], waits: [], requests: 1, failed: true,
    });
  }
});
