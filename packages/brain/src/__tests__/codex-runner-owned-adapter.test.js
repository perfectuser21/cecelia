import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codingReceipt, withLegacySelectionFields } from '../routes/__tests__/helpers/coding-pathway-receipt.js';
import { RECEIPT_FILES } from '../../scripts/fleet-worker/coding-poteto.cjs';
import { legacyTask } from '../routes/__tests__/helpers/legacy-executor-task.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const bridge = join(repo, 'packages/brain/scripts/codex-bridge/codex-bridge.cjs');
const runner = join(repo, 'packages/brain/scripts/codex-bridge/runner.sh');
const execute = (cmd, args, options) => new Promise((resolveRun, reject) => {
  const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  child.on('error', reject); child.on('close', status => resolveRun({ status, stdout, stderr }));
});
function environment(root, extra = {}) {
  const env = { PATH: process.env.PATH, HOME: root, LANG: 'C.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', ...extra };
  for (const key of ['RUNNER_SH', 'WORK_DIR', 'CODEX_HOMES', 'CODEX_PROJECT_ROOT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  return env;
}

function releaseRunner(root) {
  const target = join(root, 'packages/brain/scripts/codex-bridge/runner.sh');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(runner, 'utf8').replace(
    'if ! require_managed_model_hook; then', 'if false; then'));
  for (const file of RECEIPT_FILES) {
    const path = join(root, 'packages/brain', file);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(repo, 'packages/brain', file), path);
  }
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, '.skills-source.json'), '{}');
  writeFileSync(join(root, 'scripts/ensure-skills-source.sh'), [
    'set -eu',
    'mkdir -p "$1/.claude/skills/dev"',
    'printf "%s\\n" "fixed skill" > "$1/.claude/skills/dev/SKILL.md"',
  ].join('\n'));
  return target;
}

function withLegacyExecutor(change) {
  return task => {
    task.result = legacyTask(true).result;
    Object.assign(task.result.ship_candidate, { repo:'perfectuser21/cecelia', pr_number:41 });
    change?.(task, task.result.coding_pathway_verification, task.result.ship_candidate);
  };
}

describe('Brain 自有 legacy Codex adapter', () => {
  it('默认workspace由bridge所在仓库派生，不依赖机器用户名或~/repos', async () => {
    const root = realpathSync(mkdtempSync('/tmp/codex-owned-default-'));
    try {
      const result = await execute(process.execPath, ['-e', 'process.stdout.write(require(process.argv[1]).resolveLegacyWorkDir())', bridge], { env: environment(root) });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(repo);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('私有CLI在无Engine目录的隔离仓库完成dry-run且仅写本仓状态', async () => {
    const root = realpathSync(mkdtempSync('/tmp/codex-owned-cli-'));
    try {
      const target = join(root, 'packages/brain/scripts/codex-bridge/runner.sh');
      mkdirSync(dirname(target), { recursive: true }); copyFileSync(runner, target);
      const env = environment(root, { CODEX_HOME: join(root, 'account') });
      const init = await execute('git', ['init', '-q', root], { env });
      expect(init.status).toBe(0);
      const result = await execute('bash', [target, '--branch', 'cp-fixture', '--dry-run'], { cwd: root, env });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`ProjectRoot: ${root}`);
      expect(readFileSync(join(root, '.dev-mode.cp-fixture'), 'utf8')).toContain('provider: codex');
      expect(existsSync(join(root, 'packages/engine'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    ['仅有原话', '请优化首页', undefined],
    ['原话与历史正文', '请优化首页', '首屏必须显示最近三条任务'],
    ['仅有历史正文', '', '首页按创建时间排序'],
  ])('真实 bridge 适配器按原单取材，正常退出不再派工（%s），注入账号并如实返回非零', async (_, description, prd) => {
    const root = realpathSync(mkdtempSync('/tmp/codex-owned-bridge-'));
    const requests = [];
    const server = createServer(async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      requests.push({ method: req.method, url: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ title: '本地任务', description, result: prd ? { coding_pathway_prep_prd: { prd } } : {} }));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
      const bin = join(root, 'bin'), workspace = join(root, 'workspace'), resultFile = join(root, 'provider.json');
      mkdirSync(bin); mkdirSync(workspace);
      const provider = join(bin, 'codex-fixture');
      writeFileSync(provider, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(resultFile)},JSON.stringify({marker:require('fs').readFileSync('.dev-mode.cp-owned','utf8'),cwd:process.cwd(),args:process.argv.slice(2),home:process.env.CODEX_HOME,homes:process.env.CODEX_HOMES})+'\\n');\n`);
      chmodSync(provider, 0o755);
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'sleep'), 0o755);
      const env = environment(root, {
        CODEX_BIN: provider, CODEX_MAX_RETRIES: '2', BRAIN_URL: `http://127.0.0.1:${server.address().port}`,
        PATH: `${bin}:${process.env.PATH}`,
      });
      env.RUNNER_SH = releaseRunner(root);
      const script = `require(process.argv[1]).executeRunner(process.argv[2],'task-fixture','cp-owned',process.argv[3],{timeoutMs:10000,codexHomes:process.argv[2]}).then(()=>process.exit(90),e=>{process.stdout.write(JSON.stringify({error:e.error}));});`;
      const result = await execute(process.execPath, ['-e', script, bridge, join(root, 'account'), workspace], { cwd: root, env });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('exit_code_1');
      const launches = readFileSync(resultFile, 'utf8').trim().split('\n').map(JSON.parse);
      expect(launches).toHaveLength(1);
      for (const launch of launches) {
        const prompt = launch.args.at(-1);
        expect(prompt).toContain('/dev --task-id task-fixture');
        expect(prompt).not.toMatch(/任务 PRD（已|PRD 直接使用/);
        if (description) expect(prompt).toContain('原始需求：' + description);
        expect(prompt).toContain('本地任务');
        if (prd) expect(prompt).not.toContain(prd);
        expect(launch.marker).not.toMatch(/^step_/m);
        expect(prompt).not.toMatch(/PrepPRD|coding_pathway_prep_prd|toonflow_follow_up/i);
        expect(prompt).toContain('Poteto Mode');
        expect(prompt).toContain('dispatcher');
        expect(prompt).not.toMatch(/按原版 PLAY 核实|engine-(?:ship|pr-watchdog|worktree)|scripts\/watch-pr|重要规则/);
        expect(prompt).toMatch(/coding_pathway_selection\.actor.*原样.*claimed_by/);
        expect(prompt).toMatch(/不得.*codex:<current_run_id>/);
        expect(prompt).toMatch(/不一致.*停止写入/);
        expect(launch.args.at(-1)).toContain(join(root, '.claude/skills/dev/SKILL.md'));
      }
      expect(launches[0].args.at(-1)).not.toMatch(/沿用已登记的 PLAY|autonomous-run|autopilot-full/);
      const [actual] = launches;
      expect(actual.cwd).toBe(workspace);
      expect(actual.args[0]).toBe('exec');
      expect(actual.args).toContain('danger-full-access');
      expect(actual.args).not.toContain('--cwd');
      expect(actual.args.at(-1)).toContain('cp-owned');
      expect(actual.home).toBe(join(root, 'account')); expect(actual.homes).toBe(actual.home);
      expect(requests.map(r => r.url)).toEqual(Array(2).fill('/api/brain/tasks/task-fixture'));
      expect(requests.map(r => r.method)).toEqual(['GET', 'GET']);
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    ['blocked', 0, task => { task.status = 'blocked'; }],
    ['cancelled', 0, task => { task.status = 'cancelled'; }],
    ['错任务的 blocked', 1, task => { Object.assign(task, { id: 'other-order', status: 'blocked' }); }],
    ['Brain 读回失败', 1, (_task, res) => { res.statusCode = 503; }],
    ['缺少凭证的 completed', 1, task => { task.result = {}; }],
    ['PLAY 版本不匹配的 completed', 1, task => { task.result.coding_pathway_verification.source_revision = 'b'.repeat(40); }],
    ['已验证的 completed', 0],
    ['历史字段已验证的 completed', 0, task => {
      withLegacySelectionFields(task.result);
      task.result.coding_pathway_verification.actor = task.result.coding_pathway_selection.actor;
    }],
    ['历史字段的凭证执行者不符', 1, task => {
      withLegacySelectionFields(task.result);
      task.result.coding_pathway_verification.actor = 'other:actor';
    }],
    ['历史字段与现代冲突的 completed', 1, task => {
      withLegacySelectionFields(task.result, true).coding_pathway_selection.play = 'feature';
    }],
    ['已清认领的历史执行者 completed', 0, withLegacyExecutor()],
    ['历史候选阶段 DoD 仍待验收', 1, withLegacyExecutor(task => {
      task.status = 'in_progress';
      delete task.result.coding_pathway_verification;
    })],
    ['历史凭证无证据的 completed', 1, withLegacyExecutor((_task, proof) => { delete proof.evidence; })],
    ['历史凭证执行者不符的 completed', 1, withLegacyExecutor((_task, proof) => { proof.actor = 'other:actor'; })],
    ['历史认领者不符的 completed', 1, withLegacyExecutor(task => { task.claimed_by = 'other:actor'; })],
    ['历史凭证 HEAD 不符的 completed', 1, withLegacyExecutor((_task, proof) => { proof.head_sha = 'c'.repeat(40); })],
    ['历史凭证 PR 不符的 completed', 1, withLegacyExecutor((_task, proof) => { proof.pr_url += '2'; })],
    ['历史候选 HEAD 不符的 completed', 1, withLegacyExecutor((_task, _proof, candidate) => { candidate.head_sha = 'c'.repeat(40); })],
    ['历史候选 PR 不符的 completed', 1, withLegacyExecutor((_task, _proof, candidate) => {
      candidate.pr_url = 'https://github.com/perfectuser21/cecelia/pull/42';
    })],
    ['带 PR 的 completed_no_pr', 1, withLegacyExecutor(task => { task.status = 'completed_no_pr'; })],
    ['已验证的 completed_no_pr', 0, task => { task.status = 'completed_no_pr'; }],
  ])('编码 Runner 对 %s 只读回一次，不以重启模型补齐凭证', async (_label, expectedExit, change) => {
    const root = realpathSync(mkdtempSync('/tmp/codex-verified-terminal-'));
    const requests = [];
    const id = legacyTask().id;
    const server = createServer((req, res) => {
      requests.push([req.method, req.url]);
      res.setHeader('Content-Type', 'application/json');
      const task = { id, title: '编码验收', description: '恢复原任务', status: 'completed', claimed_by: null,
        result: codingReceipt(id) };
      if (requests.length === 1) task.status = 'in_progress';
      if (requests.length === 2) change?.(task, res);
      res.end(JSON.stringify(task));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = join(root, 'codex-fixture'), bin = join(root, 'bin'), calls = join(root, 'calls');
      const managedArgs = join(root, 'managed.json');
      mkdirSync(bin);
      writeFileSync(managedArgs, JSON.stringify(['-c', 'default_permissions="fixture"', '-c', 'permissions={}']));
      writeFileSync(provider, '#!/bin/sh\nprintf "launch\\n" >> "$CALLS"\n', { mode: 0o755 });
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const pull = {number:41,url:'https://github.com/perfectuser21/cecelia/pull/41',state:'OPEN',
        headRefName:'cp-fixture',headRefOid:'a'.repeat(40),isCrossRepository:false};
      writeFileSync(join(bin,'gh'), `#!/bin/sh\necho '${JSON.stringify(pull)}'\n`, {mode:0o755});
      const gitEnv = environment(root);
      expect((await execute('git', ['init','-q',root], {env:gitEnv})).status).toBe(0);
      expect((await execute('git', ['-C',root,'remote','add','origin','https://github.com/perfectuser21/cecelia.git'], {env:gitEnv})).status).toBe(0);
      const env = environment(root, { CODEX_BIN: provider, CODEX_MAX_RETRIES: '2', CODEX_HOME: join(root, 'account'),
        CODEX_MANAGED_ARGS_FILE: managedArgs, CALLS: calls,
        BRAIN_API_URL: `http://127.0.0.1:${server.address().port}`, PATH: `${bin}:${process.env.PATH}` });
      const result = await execute('bash', [releaseRunner(root), '--task-id', id, '--branch', 'cp-fixture'], { cwd: root, env });
      expect(result.status, result.stdout + result.stderr).toBe(expectedExit);
      if (expectedExit && _label.includes('completed')) expect(result.stderr).toContain('coding_delivery_unconfirmed');
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(requests).toEqual(Array.from({ length: 2 }, () => ['GET', `/api/brain/tasks/${id}`]));
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    ['exact', '优化首页'],
    ['exact', '计量回执'],
    ['merged', '宿主合并后读回原单'],
    ['renewed', '同一人重新认领后撤下旧请求'],
    ['exact', '请勿创建下一棒。'],
    ['exact', '登记下一棒复核 CONTRIBUTING.md 链接但不要修改文件。', 'links'],
    ['exact', '登记下一棒复核首页但不要检查 CONTRIBUTING.md 链接。', 'relay'],
    ['exact', 'Create a follow-up task to review CONTRIBUTING.md links without modifying files.', 'links'],
    ['exact', 'Create a follow-up task but do not review CONTRIBUTING.md links.', 'relay'],
    ['exact', '登记下一棒检查 CONTRIBUTING.md 链接并交报告，不要修改文件。', 'links'],
    ['exact', '登记下一棒不要改代码，只复核 CONTRIBUTING.md 链接。', 'links'],
    ['exact', '登记下一棒复核首页。当前任务需要检查 CONTRIBUTING.md 链接。', 'relay'],
    ['exact', '登记下一棒复核首页，无需检查 CONTRIBUTING.md 链接。', 'relay'],
    ['exact', '检查 CONTRIBUTING.md 链接。合并后登记下一棒复核首页。', 'relay'],
    ['exact', '结单时请自动登记下一棒，负责核对贡献指南链接。', 'links'],
    ['exact', 'Create a follow-up task to review links in CONTRIBUTING.md.', 'links'],
    ...['tool-log', 'wrong-head', 'failed', 'self', 'stale-run'].map(mode => [mode, '优化首页']),
  ])('Toonflow 仅交接可信 CLI 原候选最终消息（%s，%s）', async (mode, description, followUp) => {
    const root = realpathSync(mkdtempSync('/tmp/codex-toonflow-shipping-'));
    const id = randomUUID(), runId = randomUUID(), branch = 'cp-toonflow-proof', repoName = 'perfectuser21/zenithjoy-toonflow';
    const head = 'a'.repeat(40), base = 'b'.repeat(40), pr = 17, url = `https://github.com/${repoName}/pull/${pr}`;
    const privateRun = join(root, 'state', id, runId), marker = join(privateRun, 'shipping-request.json');
    const declaration = { action: 'request_merge', task_id: id, run_id: runId, repo: repoName, pr, head, base };
    const received = [];
    let reads = 0;
    const server = createServer((req, res) => {
      if (req.url === `/api/brain/tasks/${id}/managed-workspace-resume?run_id=${runId}`) { res.writeHead(204); res.end(); return; }
      reads += 1;
      if (existsSync(marker)) received.push(JSON.parse(readFileSync(marker, 'utf8')));
      res.end(JSON.stringify({ id, title: 'fixture', description, claimed_by: 'actor',
        claim_epoch: mode === 'renewed' && reads >= 3 ? 'new' : 'original',
        status: reads > (mode === 'exact' ? 2 : 3) ? 'blocked' : 'in_progress',
        payload: { branch, current_run_id: runId, base_sha: base, base_ref: 'refs/heads/master' },
        result: {
          coding_pathway_selection: { ...codingReceipt(id).coding_pathway_selection, actor: 'actor' },
          ship_candidate: { schema_version: 1, stage: 'candidate', task_id: id, repo: repoName, pr_number: pr,
            pr_url: url, head_sha: head, actor: 'actor', pr_state: 'OPEN', merged: false,
            current_run_id: mode === 'stale-run' ? randomUUID() : runId,
            facts: ['已实测'], dod_evidence: { 原用例通过: 'a'.repeat(64) },
            evidence: [{ path: '/tmp/receipt.json', sha256: 'a'.repeat(64), command: 'node --test',
              result: mode === 'failed' ? 'FAIL' : 'PASS', verifier: mode === 'self' ? 'actor' : 'independent', head_sha: head }],
          },
        } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const bin = join(root, 'bin'), managed = join(root, 'managed.json'), provider = join(bin, 'codex-fixture');
      mkdirSync(bin); mkdirSync(privateRun, { recursive: true });
      writeFileSync(managed, JSON.stringify(['-c', 'default_permissions="fixture"', '-c', 'permissions={}']));
      const final = mode === 'wrong-head' ? { ...declaration, head: 'c'.repeat(40) } : declaration;
      writeFileSync(provider, `#!${process.execPath}\nconst i = process.argv.indexOf('--output-last-message');
const prompt = process.argv.at(-1);
require('node:fs').writeFileSync(${JSON.stringify(join(root, 'prompt'))}, prompt);
if (process.argv.includes('--json')) {
  process.stdout.write([
    { type:'thread.started' }, { type:'turn.started' },
    { type:'item.completed', item:{type:'command_execution',aggregated_output:'private-tool-output'} },
    { type:'turn.completed', usage:{input_tokens:17,cached_input_tokens:5,output_tokens:0} },
  ].map(item => JSON.stringify(item)).join('\\n'));
} else console.log(${JSON.stringify(JSON.stringify(declaration))});
if (i >= 0 && ${JSON.stringify(mode)} !== 'tool-log') require('node:fs').writeFileSync(process.argv[i+1], ${JSON.stringify(JSON.stringify(final))});\n`, { mode: 0o755 });
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const pull = { number: pr, url, state: 'OPEN', headRefName: branch, headRefOid: head, isCrossRepository: false };
      writeFileSync(join(bin, 'gh'), `#!/bin/sh
if [ -f "${marker}" ]; then
  echo '${JSON.stringify({ ...pull, state: mode === 'merged' ? 'MERGED' : 'OPEN' })}'
else
  echo '${JSON.stringify(pull)}'
fi
`, { mode: 0o755 });
      const env = environment(root, { CODEX_BIN: provider, CODEX_MAX_RETRIES: '2', CODEX_MANAGED_ARGS_FILE: managed,
        ...(description === '计量回执' ? {POTETO_EXPECTED_RUN:runId,POTETO_EXPECTED_OWNER:'actor'} : {}),
        CODEX_HOME: join(root, 'account'), POTETO_TOONFLOW_SHIPPING_RUN_ROOT: privateRun, POTETO_TOONFLOW_MANAGED_BASE: base,
        BRAIN_API_URL: `http://127.0.0.1:${server.address().port}`, PATH: `${bin}:${process.env.PATH}` });
      expect((await execute('git', ['init', '-q'], { cwd: root, env })).status).toBe(0);
      expect((await execute('git', ['remote', 'add', 'origin', `https://github.com/${repoName}.git`], { cwd: root, env })).status).toBe(0);
      const result = await execute('bash', [releaseRunner(root), '--task-id', id, '--branch', branch], { cwd: root, env });
      expect(result.status, result.stdout + result.stderr).toBe(['exact', 'merged'].includes(mode) ? 0 : 1);
      if (mode === 'merged') expect(reads).toBe(4);
      if (mode === 'renewed') expect(reads).toBe(3);
      if (description === '计量回执') {
        expect(result.stdout).not.toContain('private-tool-output');
        const usageFile = join(root,'usage.json');
        expect(existsSync(usageFile) ? JSON.parse(readFileSync(usageFile,'utf8')) : []).toEqual([
          [{input_tokens:17,cached_input_tokens:5,output_tokens:0}],
        ]);
      }
      const prompt = readFileSync(join(root, 'prompt'), 'utf8');
      expect(prompt).not.toMatch(/PrepPRD|coding_pathway_prep_prd|开始改代码前 PATCH|"prd"/i);
      expect(prompt).toContain('恢复原 PR ' + url);
      expect(prompt).toContain(head);
      expect(prompt).not.toMatch(/\b(?:Intent|DoD)\b/i);
      expect(prompt).toContain('原用例通过');
      expect(prompt).toContain('request_merge');
      if (followUp) {
        expect(prompt).toContain('toonflow_follow_up');
        expect(prompt).toContain('dispatch_headless');
        expect(prompt).toContain('current_run_id');
      } else {
        expect(prompt).not.toMatch(/toonflow_follow_up|dispatch_headless|CONTRIBUTING\.md/);
      }
      expect(prompt.includes('link_review')).toBe(followUp === 'links');
      expect(received).toEqual(['exact', 'merged', 'renewed'].includes(mode) ? [declaration] : []);
      expect(existsSync(marker)).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['code-failure', 'passed', 'infrastructure-failure'])('Workspace 未结单时不另启一轮模型或自行复判 CI（%s）', async scenario => {
    const root = realpathSync(mkdtempSync('/tmp/codex-workspace-handoff-'));
    const id = 'original-workspace-pilot';
    const runId = '0f63c036-0ba4-4f5b-8598-b74621adb73c';
    const branch = 'cp-workspace-pilot';
    const repoName = 'perfectuser21/zenithjoy-workspace';
    const url = `https://github.com/${repoName}/pull/17`;
    const head = 'b'.repeat(40);
    const methods = [];
    const server = createServer((req, res) => {
      methods.push(req.method);
      const result = methods.length === 1 ? {} : {
        ship_candidate: { task_id: id, repo: repoName, pr_number: 17, pr_url: url, head_sha: head,
          actor: 'fixture-owner', pr_state: 'OPEN', merged: false },
        coding_pathway_stage_verification: { task_id: id, pr_url: url, head_sha: head, evidence: [{ criterion: 'fixture' }] },
      };
      res.end(JSON.stringify({ id, status: methods.length > 2 ? 'blocked' : 'in_progress', claimed_by: 'fixture-owner',
        payload: { branch, current_run_id: runId }, result }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const bin = join(root, 'bin'), calls = join(root, 'calls'), managed = join(root, 'managed.json');
      mkdirSync(bin);
      writeFileSync(managed, JSON.stringify(['-c', 'default_permissions="fixture"', '-c', 'permissions={}']));
      const provider = join(bin, 'codex-fixture');
      writeFileSync(provider, '#!/bin/sh\nprintf "launch\\n" >> "$CALLS"\n', { mode: 0o755 });
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const githubRun = { databaseId: 876, headSha: head, status: 'completed', headBranch: branch,
        event: 'pull_request', conclusion: scenario === 'passed' ? 'success' : 'failure' };
      const githubJobs = { ...githubRun, jobs: [{ name: 'Dashboard Lint, Typecheck and Build',
        status: 'completed', conclusion: 'failure', steps: [{ name: scenario === 'infrastructure-failure'
          ? 'Install dependencies' : 'Typecheck Dashboard', status: 'completed', conclusion: 'failure' }] }] };
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s/%s\\n' "$1" "$2" >> "$GITHUB_CALLS"\ncase "$1/$2" in
pr/view) printf '%s\\n' '${JSON.stringify({ number: 17, url,
        state: 'OPEN', headRefName: branch, headRefOid: head, isCrossRepository: false })}' ;;
run/list) printf '%s\\n' '${JSON.stringify([githubRun])}' ;;
run/view) printf '%s\\n' '${JSON.stringify(githubJobs)}' ;;
*) exit 1 ;;
esac\n`, { mode: 0o755 });
      const env = environment(root, { CODEX_BIN: provider, CODEX_MAX_RETRIES: '2', CODEX_MANAGED_ARGS_FILE: managed,
        CODEX_HOME: join(root, 'account'), CALLS: calls, GITHUB_CALLS: join(root, 'github-calls'),
        POTETO_WORKSPACE_HANDOFF_RUN: runId,
        BRAIN_API_URL: `http://127.0.0.1:${server.address().port}`, PATH: `${bin}:${process.env.PATH}` });
      expect((await execute('git', ['init', '-q'], { cwd: root, env })).status).toBe(0);
      expect((await execute('git', ['remote', 'add', 'origin', `https://github.com/${repoName}.git`], { cwd: root, env })).status).toBe(0);
      const result = await execute('bash', [releaseRunner(root), '--task-id', id, '--branch', branch], { cwd: root, env });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const githubCalls = existsSync(env.GITHUB_CALLS) ? readFileSync(env.GITHUB_CALLS, 'utf8') : '';
      const trace = `Brain: ${methods.join(', ')}\nGitHub:\n${githubCalls}\n${result.stdout}\n${result.stderr}`;
      expect(readFileSync(calls, 'utf8'), trace).toBe('launch\n');
      expect(methods).toEqual(['GET', 'GET']);
      expect(existsSync(join(root, `.dev-mode.${branch}`))).toBe(true);
      expect(githubCalls).not.toContain('run/list');
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([{ args: [] }, { args: ['--unknown-arg', 'fixture'] }])('私有CLI拒绝缺参数或未知参数：%j', async ({ args }) => {
    const root = realpathSync(mkdtempSync('/tmp/codex-owned-args-'));
    try {
      const result = await execute('bash', [runner, ...args], { env: environment(root) });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/用法|未知参数/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('机器仅安装官方 codex 命令时也能解析执行二进制', async () => {
    const root = realpathSync(mkdtempSync('/tmp/codex-official-cli-'));
    try {
      const cli = join(root, 'codex');
      writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const code = `process.stdout.write(require(process.argv[1]).resolveCodexBin({PATH:process.argv[2]},process.argv[3]));`;
      const result = await execute(process.execPath, ['-e', code, bridge, root, join(root, 'old-codex-bin')], { env: environment(root) });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(cli);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('固定版本 Skill 校验失败时不会启动编码会话或建立任务锁', async () => {
    const root = realpathSync(mkdtempSync('/tmp/codex-skill-missing-'));
    try {
      const target = join(root, 'packages/brain/scripts/codex-bridge/runner.sh');
      mkdirSync(dirname(target), { recursive: true }); copyFileSync(runner, target);
      const provider = join(root, 'codex-fixture'), marker = join(root, 'provider-invoked');
      writeFileSync(provider, '#!/bin/sh\ntouch "$PROVIDER_MARKER"\n', { mode: 0o755 });
      const env = environment(root, {
        CODEX_BIN: provider, PROVIDER_MARKER: marker, CODEX_MAX_RETRIES: '1', BRAIN_API_URL: 'http://127.0.0.1:1',
      });
      const result = await execute('bash', [target, '--branch', 'cp-missing-skill', '--task-id', 'task-fixture'], { cwd: root, env });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('coding_skill_source_unavailable');
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(root, '.dev-lock.cp-missing-skill'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('受管启动使用已准备的权限参数，配置缺损时不调用模型', async () => {
    const root = realpathSync(mkdtempSync('/tmp/codex-managed-args-'));
    try {
      const provider = join(root, 'codex-fixture'), bin = join(root,'bin'), call = join(root,'argv.json');
      mkdirSync(bin);
      writeFileSync(join(bin,'sleep'), '#!/bin/sh\nexit 0\n', {mode:0o755});
      writeFileSync(provider, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(call)},JSON.stringify(process.argv.slice(2)));\n`, {mode:0o755});
      const managed = join(root,'managed.json');
      const env = environment(root,{CODEX_BIN:provider, CODEX_MAX_RETRIES:'1', CODEX_MANAGED_ARGS_FILE:managed,
        PATH:`${bin}:${process.env.PATH}`});
      const cli = await execute('bash',[runner,'--branch','cp-managed-fixture','--skill','fixture'],{cwd:root,env});
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain('coding_managed_permission_unavailable');
      expect(existsSync(call)).toBe(false);
      writeFileSync(managed, JSON.stringify(['-c','default_permissions="commander_activity"','-c','permissions={fixture="policy with spaces"}']));
      await execute('bash',[runner,'--branch','cp-managed-fixture','--skill','fixture'],{cwd:root,env});
      expect(JSON.parse(readFileSync(call,'utf8')).slice(3,7)).toEqual(['-c','default_permissions="commander_activity"','-c','permissions={fixture="policy with spaces"}']);
      expect(readFileSync(call,'utf8')).not.toContain('danger-full-access');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('OAuth账号执行不读取openai.env或注入API key；quota换号与恢复prompt仍有效', async () => {
    const root = realpathSync(mkdtempSync('/tmp/codex-owned-oauth-'));
    try {
      const bin = join(root, 'bin'), log = join(root, 'provider.jsonl');
      mkdirSync(bin); mkdirSync(join(root, '.credentials'));
      writeFileSync(join(root, '.credentials/openai.env'), 'export CODEX_API_KEY=forbidden\nexport OPENAI_API_KEY=forbidden\ntouch "$HOME/credentials-read"\n');
      const provider = join(bin, 'codex-fixture');
      writeFileSync(provider, `#!${process.execPath}\nconst fs=require('fs'),p=${JSON.stringify(log)};const count=fs.existsSync(p)?fs.readFileSync(p,'utf8').trim().split('\\n').length:0;fs.appendFileSync(p,JSON.stringify({home:process.env.CODEX_HOME,key:process.env.CODEX_API_KEY??null,openaiKey:process.env.OPENAI_API_KEY??null,args:process.argv.slice(2)})+'\\n');if(count===0){console.log('Quota exceeded');process.exit(1);}\n`);
      chmodSync(provider, 0o755);
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'sleep'), 0o755);
      const first = join(root, 'oauth-first'), second = join(root, 'oauth-second');
      const env = { ...environment(root, { CODEX_BIN: provider, CODEX_MAX_RETRIES: '2', CODEX_MODEL: 'fixture-model', PATH: `${bin}:${process.env.PATH}` }),
        CODEX_HOMES: `${first}:${second}`, CODEX_HOME: join(root, 'unused-fallback'), CODEX_PROJECT_ROOT: root };
      const result = await execute('bash', [runner, '--branch', 'cp-oauth', '--skill', 'fixture-skill'], { cwd: root, env });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(calls.map(call => call.home)).toEqual([first, second, second]);
      expect(calls.every(call => call.key === null && call.openaiKey === null)).toBe(true);
      expect(existsSync(join(root, 'credentials-read'))).toBe(false);
      expect(calls[0].args.at(-1)).toContain('/fixture-skill');
      expect(calls[2].args.at(-1)).toContain('恢复上一次中断');
      expect(calls[0].args.slice(0, 5)).toEqual(['exec', '--model', 'fixture-model', '--sandbox', 'danger-full-access']);
      expect(calls.every(call => !call.args.includes('--cwd'))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
