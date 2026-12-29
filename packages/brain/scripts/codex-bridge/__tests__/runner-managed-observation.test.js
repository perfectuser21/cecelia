import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const run = 'a3f4c997-137c-4984-98a3-1e3273909b4c';
const task = '91a83e47-3132-4a67-87bb-41a85fb87413';
const project = 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
const repo = 'perfectuser21/cecelia';
const route = `/api/brain/tasks/${task}/managed-pr-observation?run_id=${run}`;

function prompt({ payload, result, env } = {}) {
  const snapshot = {
    id: task, status: 'in_progress', project_id: project, claimed_by: 'owner', result,
    payload: { director_request: true, current_run_id: run, branch: 'cp-test', base_repo: repo, ...payload },
  };
  return execFileSync('bash', ['-euc', 'source ./coding-skill.sh; require_runner_binding; coding_task_scope_context'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8',
    env: { PATH: process.env.PATH, TASK_SNAPSHOT: JSON.stringify(snapshot), TASK_ID: task, BRANCH: 'cp-test',
      BOUND_RUN: run, BOUND_OWNER: 'owner', BOUND_CLAIM: '{}', CODEX_MANAGED_ARGS_FILE: '/managed',
      GH_TOKEN: 'private-fixture-value', ...env },
  });
}

it('受管原单可经 Brain 只读核验 PR，给出的 jq 仅生成观察证据', () => {
  const output = prompt();
  expect(output).toContain(route);
  expect(output).toContain('首次登记候选');
  expect(output).toContain('独立核验');
  expect(output).toContain('交接');
  expect(output).toContain('git status --porcelain');
  expect(output).toContain('不得代签');
  expect(output).not.toContain('private-fixture-value');
  const filter = output.split('\n').find(line => line.startsWith('{result:{ship_candidate:'));
  const observed = { task_id: task, run_id: run, actor: 'owner', repo, branch: 'cp-test',
    pr_number: 42, pr_url: `https://github.com/${repo}/pull/42`, head_sha: 'a'.repeat(40),
    base_sha: 'b'.repeat(40), pr_state: 'OPEN' };
  const artifact = '/tmp/pr.json', digest = 'f'.repeat(64);
  const patch = JSON.parse(execFileSync('jq', ['--arg', 'path', artifact, '--arg', 'sha', digest, filter],
    { input: JSON.stringify({ ...observed, private: 'secret' }), encoding: 'utf8' }));
  const { run_id, base_sha, ...identity } = observed;
  expect(patch).toEqual({ result: { ship_candidate: {
    ...identity, schema_version: 1, stage: 'candidate', current_run_id: run_id, merged: false,
    recorded_at: expect.any(String), facts: [expect.any(String)], dod_evidence: {},
    evidence: [{ path: artifact, sha256: digest, command: expect.stringContaining(route), result: 'OBSERVED' }],
  } } });
});

it.each([{ result: { ship_candidate: {} } }, { env: { MANAGED_CECELIA_RESUME: 'true' } }])(
  '已登记或恢复中的原单沿用原入口，仅提示同项目脱敏退出读取', options => {
    const output = prompt(options);
    expect(output).not.toContain(route);
    expect(output).toContain(`?director_project=${project}`);
    expect(output).toContain('managed_coding_exit');
    for(const word of ['Codex','unconfirmed','claim_epoch','observed_running'])expect(output).toContain(word);
  },
);

it.each([{ env: { CODEX_MANAGED_ARGS_FILE: '' } }, { payload: { director_request: false } },
  { payload: { base_repo: 'perfectuser21/other' } }])('其他入口不展示受管授权提示', options => {
  expect(prompt(options)).not.toMatch(/managed-pr-observation|director_project=/);
});
