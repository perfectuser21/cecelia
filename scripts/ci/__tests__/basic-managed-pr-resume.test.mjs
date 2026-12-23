import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { RECEIPT_FILES } from '../../../packages/brain/scripts/fleet-worker/coding-poteto.cjs';

const runner = fileURLToPath(new URL('../../../packages/brain/scripts/codex-bridge/runner.sh', import.meta.url));
const taskId = 'd00dbb8a-2b1c-41d5-8ec9-01aa26016b31';
const repo = 'perfectuser21/cecelia';
const branch = 'cp-existing';
const url = `https://github.com/${repo}/pull/71`;
const head = '1'.repeat(40);

async function run(t, { candidateAt = 1, workspace = false, remote = {}, rejectRemote = false, first = {}, second = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'poteto-managed-pr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = join(root, 'packages/brain/scripts/codex-bridge/runner.sh');
  const scripts = join(root, 'scripts');
  const bin = join(root, 'bin');
  for (const path of [dirname(controller), scripts, bin]) mkdirSync(path, { recursive: true });
  copyFileSync(runner, controller);
  for (const file of RECEIPT_FILES) {
    const target = join(root, 'packages/brain', file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(dirname(runner), '../..', file), target);
  }
  writeFileSync(join(root, '.skills-source.json'), '{}');
  writeFileSync(join(scripts, 'ensure-skills-source.sh'),
    'mkdir -p "$1/.claude/skills/dev"; printf fixture > "$1/.claude/skills/dev/SKILL.md"\n');
  const managedArgs = join(root, 'managed.json');
  writeFileSync(managedArgs, JSON.stringify(['-c', 'default_permissions="fixture"', '-c', 'permissions={}']));
  const calls = join(root, 'prompts');
  const github = join(root, 'github');
  writeFileSync(calls, '');
  writeFileSync(github, '');
  const codex = join(bin, 'codex-fixture');
  writeFileSync(codex, `#!${process.execPath}
require('node:fs').copyFileSync('.dev-mode.${branch}', process.env.CALLS + '.marker');
require('node:fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.at(-1)) + '\\n');
`, { mode: 0o700 });
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
require('node:fs').appendFileSync(process.env.GITHUB_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.REJECT_REMOTE === 'true') process.exit(1);
console.log(process.env.GITHUB_PR);
`, { mode: 0o700 });
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf "%s\\n" "https://github.com/perfectuser21/cecelia.git"\n', { mode: 0o700 });
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

  let reads = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, `/api/brain/tasks/${taskId}`);
    reads += 1;
    const candidate = { task_id: taskId, repo, pr_number: 71, pr_url: url, head_sha: head };
    const status = reads >= 4 ? 'blocked' : 'in_progress';
    const result = reads >= candidateAt ? { ship_candidate: candidate } : {};
    res.setHeader('content-type', 'application/json');
    if (reads === 1) res.statusCode = first.http ?? 200;
    if (reads === 1 && first.raw !== undefined) return res.end(first.raw);
    res.end(JSON.stringify({ id: taskId, title: '原任务', description: '原验收', status, result,
      claimed_by: "worker", payload: { branch, current_run_id: "original" }, ...(reads === 1 ? first.task : second) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const child = spawn('bash', [controller, '--task-id', taskId, '--branch', branch], {
      cwd: root,
      env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`,
        CODEX_PROJECT_ROOT: root, CODEX_BIN: codex, CODEX_MANAGED_ARGS_FILE: managedArgs,
        ...(workspace && {
          POTETO_REGISTERED_BASE_REF: 'refs/heads/main', POTETO_REGISTERED_BASE_SHA: head,
          POTETO_WORKSPACE_SHIPPING_RUN_ROOT: root, POTETO_WORKSPACE_SHIPPING_BASE: head,
        }),
        POTETO_EXPECTED_RUN: 'original', POTETO_EXPECTED_OWNER: 'worker', CODEX_MAX_RETRIES: '2', BRAIN_API_URL: `http://127.0.0.1:${server.address().port}`,
        CALLS: calls, GITHUB_CALLS: github, REJECT_REMOTE: String(rejectRemote),
        GITHUB_PR: JSON.stringify({ number: 71, url, headRefName: branch, headRefOid: head, state: 'OPEN',
          isCrossRepository: false, ...remote }) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    const lines = path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    const marker = calls + '.marker';
    return { status, stderr, marker, prompts: lines(calls), github: lines(github) };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function assertNativeDelivery(prompt) {
  assert.doesNotMatch(prompt, /watchdog|MERGE_READY|PrepPRD|coding_pathway_prep_prd|toonflow_follow_up/i);
  assert.match(prompt, /Poteto Mode/);
  assert.match(prompt, /coding_pathway_selection/);
  assert.match(prompt, /独立评审.*双版实测/);
  assert.doesNotMatch(prompt, /Babysit drive|scripts\/watch-pr|用 engine-ship 将/);
  assert.match(prompt, /ship_candidate\.evidence.*dod_evidence/);
}

test('受管 Workspace 只看护一次，受保护合并仍交宿主', async t => {
  const result = await run(t, { candidateAt: Infinity, workspace: true });
  assert.equal(result.status, 0, result.stderr);
  const prompt = result.prompts[0];
  assert.match(prompt, /refs\/heads\/main/);
  assert.match(prompt, /"action":"request_merge".*zenithjoy-workspace.*宿主/);
  assertNativeDelivery(prompt);
});

test('新进程恢复已有候选时第一轮直奔原 PR 的 CI 修复', async t => {
  const result = await run(t);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.github.length > 0);
  assertNativeDelivery(result.prompts[0]);
  assert.match(result.prompts[0], /autonomous-run.*autopilot-full/);
  assert.match(result.prompts[0], new RegExp(head));
  assert.ok(result.prompts[0].includes(url));
  assert.doesNotMatch(result.prompts[0], /必须从头执行|\/dev --task-id/);
});

test('第一次交候选后中断，第二轮复用同一 PR 和验收', async t => {
  const result = await run(t, { candidateAt: 2 });
  assert.equal(result.status, 0, result.stderr);
  assertNativeDelivery(result.prompts[0]);
  assert.doesNotMatch(result.prompts[0], /request_merge/);
  const marker = readFileSync(result.marker, 'utf8');
  assert.deepEqual(marker.match(/^task_id:.*$/gm), [`task_id: ${taskId}`]);
  assert.deepEqual(marker.match(/^step_.*$/gm), ['step_4_ship: pending']);
  assert.ok(result.prompts[1].includes(url));
  assertNativeDelivery(result.prompts[1]);
});

test('错提交、跨仓、GitHub 未知时不会让模型另开 PR 或修错分支', async t => {
  for (const options of [{ remote: { headRefOid: '0'.repeat(40) } }, { remote: { isCrossRepository: true } }, { rejectRemote: true }]) {
    const result = await run(t, options);
    assert.notEqual(result.status, 0);
    assert.equal(result.prompts.length, 0);
    assert.match(result.stderr, /coding_pr_resume_unconfirmed/);
  }
});

test('首次原单未确认不执行，已终态直接收尾', async t => {
  for (const first of [{ http: 503, task: { result: {} } }, { raw: ' \n' }, { task: { id: 'other', result: {} } }]) {
    const result = await run(t, { first });
    assert.notEqual(result.status, 0);
    assert.equal(result.prompts.length, 0);
    assert.equal(result.github.length, 0);
  }
  const terminal = await run(t, { first: { task: { status: 'cancelled' } } });
  assert.equal(terminal.status, 0);
  assert.equal(terminal.prompts.length, 0);
  assert.equal(terminal.github.length, 0);
});

test('受管恢复前暂停、改派或换运行批次均停止，不再发起第二轮', async t => {
  for (const second of [{ status: 'paused' }, { claimed_by: 'other' }, { payload: { branch, current_run_id: 'new' } }]) {
    const result = await run(t, { second });
    assert.equal(result.prompts.length, 1);
    assert.match(result.stderr, /coding_managed_binding_lost/);
  }
});
