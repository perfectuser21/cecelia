import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { RECEIPT_FILES } from '../../../packages/brain/scripts/fleet-worker/coding-poteto.cjs';

const runner = fileURLToPath(new URL('../../../packages/brain/scripts/codex-bridge/runner.sh', import.meta.url));
const taskId = 'd00dbb8a-2b1c-41d5-8ec9-01aa26016b31';
const runId = 'd00dbb8a-2b1c-41d5-8ec9-01aa26016b32';
const repo = 'perfectuser21/cecelia';
const branch = 'cp-existing';
const url = `https://github.com/${repo}/pull/71`;
const head = '1'.repeat(40);
const lock = JSON.parse(readFileSync(new URL('../../../.skills-source.json', import.meta.url)));
const previous = { ...lock, revision: '3904b6d123e075bd0b38067b1a41a2eb98d8d0dd' };

async function run(t, { parentEnv = process.env, candidateAt = 1, workspace = false, native, remote = {}, rejectRemote = false,
  first = {}, second = {}, readErrors = [], stopAt = 4, legacy = false, omitExpected = false, authorityScope = null, quota = false, interrupted = false, output = '' } = {}) {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'poteto-managed-pr-')));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'repository');
  const common = join(sandbox, 'source/.git');
  mkdirSync(root); mkdirSync(dirname(common));
  if (!native) execFileSync('git', ['init', '--bare', '-q', common]);
  const release = native ? join(root, 'release') : root;
  const controller = join(release, 'packages/brain/scripts/codex-bridge/runner.sh');
  const scripts = join(release, 'scripts');
  const bin = join(root, 'bin');
  for (const path of [dirname(controller), scripts, bin]) mkdirSync(path, { recursive: true });
  const worktreeBase = sandbox;
  const upstream = join(root, 'pstack-source');
  mkdirSync(upstream);
  execFileSync('git', ['init', '-q', '-b', 'cp-fixture', upstream]);
  for (const file of ['pstack/skills/poteto-mode/SKILL.md', 'pstack/skills/poteto-mode/worker.md', 'cursor-team-kit/skills/deslop/SKILL.md']) {
    mkdirSync(dirname(join(upstream, file)), { recursive: true });
    writeFileSync(join(upstream, file), '原稿夹具\n');
  }
  execFileSync('git', ['-C', upstream, 'add', '.']);
  execFileSync('git', ['-C', upstream, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const pstackRevision = execFileSync('git', ['-C', upstream, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(controller, readFileSync(runner, 'utf8').replace(
    'if ! require_managed_model_hook; then', 'if ! printf \"x\\n\" >> \"$HOOK_CALLS\"; then'));

  for (const file of RECEIPT_FILES) {
    const target = join(release, 'packages/brain', file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(dirname(runner), '../..', file), target);
  }
  writeFileSync(join(root, '.skills-source.json'), JSON.stringify(native?.lock ?? lock));
  if (native) {
    writeFileSync(join(release, '.skills-source.json'), JSON.stringify(native.release ?? lock));
    const git = (...args) => execFileSync('git', args, { cwd: root });
    git('init', '-q', '-b', native.branch ?? branch, '--separate-git-dir', common);
    git('remote', 'add', 'origin', native.origin ?? 'https://github.com/perfectuser21/cecelia.git');
    if (native.marker) writeFileSync(join(root, '.dev-mode.' + branch), native.marker);
    if (native.existingLock) writeFileSync(join(root, '.dev-lock.' + branch), native.existingLock);
  }
  const skillLock = JSON.stringify({repository:'cursor/plugins',revision:pstackRevision});
  const skillHashes = Object.fromEntries(Object.entries({'.claude/skills/dev/SKILL.md':'fixture', '.claude/skills/dev/pstack.lock.json':skillLock})
    .map(([path, content]) => [path, createHash('sha256').update(content).digest('hex')]));
  const state = JSON.stringify({revision:(native?.release ?? lock).revision, files:skillHashes});
  const catalogue = join(release,'.skills-source','distribution','catalog.json');
  mkdirSync(dirname(catalogue), {recursive:true});
  writeFileSync(catalogue, JSON.stringify({profiles:{cecelia:{files:Object.entries(skillHashes).map(([path,sha256]) => ({path,sha256,mode:'100644'}))}}}));
  writeFileSync(join(scripts, 'ensure-skills-source.sh'),
    `mkdir -p "$1/.claude/skills/dev"; printf fixture > "$1/.claude/skills/dev/SKILL.md"; printf '%s' '${skillLock}' > "$1/.claude/skills/dev/pstack.lock.json"; printf '%s' '${state}' > "$1/.skills-source-state.json"\n`);
  const managedArgs = join(root, 'managed.json');
  writeFileSync(managedArgs, JSON.stringify(['-c', 'default_permissions="commander_activity"', '-c',
    `permissions={"commander_activity"={"extends"=":workspace","filesystem"={${JSON.stringify(root)}="write",${JSON.stringify(worktreeBase)}="write"},"network"={"enabled"=true}}}`]));
  const calls = join(root, 'prompts');
  const hookCalls = join(root, 'hook-calls');
  writeFileSync(hookCalls, '');
  const github = join(root, 'github');
  writeFileSync(calls, '');
  writeFileSync(github, '');
  const codex = join(bin, 'codex-fixture');
  writeFileSync(codex, `#!${process.execPath}
require('node:fs').copyFileSync('.dev-mode.${branch}', process.env.CALLS + '.marker');
require('node:fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.at(-1)) + '\\n');
process.stdout.write(${JSON.stringify(output)});
if (${interrupted}) process.exit(1);
if (${quota} && require('node:fs').readFileSync(process.env.CALLS, 'utf8').trim().split('\\n').length <= 3) {
  console.error('Quota exceeded');
  process.exit(1);
}
`, { mode: 0o700 });
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
require('node:fs').appendFileSync(process.env.GITHUB_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.REJECT_REMOTE === 'true') process.exit(1);
if (process.env.REJECT_REMOTE === 'once' && require('node:fs').readFileSync(process.env.GITHUB_CALLS, 'utf8').trim().split('\\n').length === 1) {
  console.error('HTTP 503: Service Unavailable');
  process.exit(1);
}
console.log(process.env.GITHUB_PR);
`, { mode: 0o700 });
  const admin = join(common, 'worktrees/repository');
  mkdirSync(admin, {recursive:true});
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *'.skills-source'*'distribution/catalog.json'*) cat '${catalogue}';; *pstack-source*|*.pstack-home*) exec /usr/bin/git "$@";; *'rev-parse --absolute-git-dir'*) printf '%s\\n' '${admin}';; *'rev-parse --git-common-dir'*) printf '%s\\n' '${common}';; *) ${native ? 'exec /usr/bin/git "$@"' : "printf '%s\\n' 'https://github.com/perfectuser21/cecelia.git'"};; esac\n`, { mode: 0o700 });
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

  let reads = 0, lastTask;
  const methods = [];
  const server = createServer((req, res) => {
    const address = new URL(req.url, 'http://fixture');
    if (address.pathname.endsWith('/managed-workspace-resume')) {
      const valid = req.method === 'GET' && address.pathname === `/api/brain/tasks/${taskId}/managed-workspace-resume`
        && address.searchParams.size === 1 && address.searchParams.get('run_id') === runId
        && lastTask?.id === taskId && lastTask?.payload?.current_run_id === runId
        && lastTask?.claimed_by === 'worker' && lastTask?.status === 'in_progress';
      res.writeHead(valid ? 204 : 403); return res.end();
    }
    assert.equal(address.pathname, `/api/brain/tasks/${taskId}`);
    methods.push(req.method);
    if (address.searchParams.has('director_scope_run')) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ ...lastTask, director_scope_authority:{run_id:address.searchParams.get('director_scope_run'),scope:authorityScope} }));
    }
    if (reads === 1 && readErrors.length) {
      res.statusCode = readErrors.shift();
      return res.end('unavailable');
    }
    reads += 1;
    const candidate = { task_id: taskId, repo, pr_number: 71, pr_url: url, head_sha: head };
    const status = reads >= stopAt ? 'blocked' : 'in_progress';
    const result = reads >= candidateAt ? { ship_candidate: candidate } : {};
    res.setHeader('content-type', 'application/json');
    if (reads === 1 || first.offline) res.statusCode = first.http ?? 200;
    if (reads === 1 && first.raw !== undefined) return res.end(first.raw);
    lastTask = { id: taskId, title: '原任务', description: '原验收', status, result,
      claimed_by: "worker", payload: { branch, current_run_id: runId, repo: "cecelia", ...native?.payload }, ...(reads === 1 ? first.task : second) };
    res.end(JSON.stringify(lastTask));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const child = spawn('bash', [controller, '--task-id', taskId, '--branch', branch], {
      cwd: root,
      env: { ...parentEnv, HOME: root, PATH: `${bin}:${parentEnv.PATH}`,
        CODEX_PROJECT_ROOT: root, CODEX_BIN: codex, CODEX_MANAGED_ARGS_FILE: legacy ? '' : managedArgs,
        SKILLS_SOURCE_DIR: join(release, '.skills-source'),
        WORKTREE_BASE: worktreeBase, PSTACK_UPSTREAM_LOCAL: upstream,
        ...native?.env,
        ...(workspace && {
          POTETO_REGISTERED_BASE_REF: 'refs/heads/main', POTETO_REGISTERED_BASE_SHA: head,
          POTETO_WORKSPACE_SHIPPING_RUN_ROOT: root, POTETO_WORKSPACE_SHIPPING_BASE: head,
        }),
        POTETO_EXPECTED_RUN: legacy || omitExpected ? '' : runId, POTETO_EXPECTED_OWNER: legacy || omitExpected ? '' : 'worker',
        CODEX_MAX_RETRIES: '2', BRAIN_API_URL: `http://127.0.0.1:${server.address().port}`,
        CALLS: calls, HOOK_CALLS: hookCalls, GITHUB_CALLS: github, REJECT_REMOTE: String(rejectRemote),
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
    return { status, stderr, marker, methods, hookChecks: readFileSync(hookCalls, 'utf8').trim().split('\n').filter(Boolean).length, original: join(root, '.dev-mode.' + branch), lockPath: join(root, '.dev-lock.' + branch), prompts: lines(calls), github: lines(github) };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function assertNativeDelivery(prompt) {
  assert.doesNotMatch(prompt, /watchdog|MERGE_READY|PrepPRD|coding_pathway_prep_prd|toonflow_follow_up/i);
  assert.match(prompt, /Poteto Mode/);
  assert.doesNotMatch(prompt, /autonomous-run|autopilot-full|沿用已登记的 PLAY|从缺失证据继续|OPEN 时修复|合并后读回目标分支和约定结果再结单/);
  assert.match(prompt, /coding_pathway_selection/);
  assert.doesNotMatch(prompt, /双版实测|独立评审|不得代验/);
  assert.doesNotMatch(prompt, /Babysit drive|scripts\/watch-pr|engine-(?:ship|pr-watchdog|worktree)/);
  assert.doesNotMatch(prompt, /ship_candidate\.evidence|dod_evidence/);
}

test('旧启动器缺少显式运行字段时仍不能绕过冻结写域', async t => {
  const scope = {resolver:'director-cecelia-f1-v1',status:'frozen',domain_version:1,domain:'ci_tests'};
  for (const options of [{legacy:true}, {omitExpected:true}]) {
    const result = await run(t, {...options, native:{payload:{director_coding_scope:scope}}, authorityScope:scope, stopAt:Infinity});
    assert.equal(result.status, 1);
    assert.equal(result.prompts.length, 0);
    assert.match(result.stderr, /coding_f1_scope_permission_unavailable/);
  }
});

test('受管 Workspace 只看护一次，受保护合并仍交宿主', async t => {
  const result = await run(t, { candidateAt: Infinity, workspace: true, stopAt: 2 });
  assert.equal(result.status, 0, result.stderr);
  const prompt = result.prompts[0];
  assert.match(prompt, /refs\/heads\/main/);
  assert.match(prompt, /"action":"request_merge".*zenithjoy-workspace.*宿主/);
  assertNativeDelivery(prompt);
});

test('父会话指定外部技能源时仍从夹具恢复原候选', async t => {
  const parentEnv = { ...process.env, SKILLS_SOURCE_DIR: join(tmpdir(), 'parent-checkout') };
  const result = await run(t, { parentEnv, stopAt: 2 });
  assert.equal(result.status, 0, result.stderr);
  assertNativeDelivery(result.prompts[0]);
  assert.ok(result.prompts[0].includes(url));
});

test('新进程恢复已有候选时第一轮直奔原 PR 的 CI 修复', async t => {
  const result = await run(t, { stopAt: 2 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.github.length > 0);
  assertNativeDelivery(result.prompts[0]);
  assert.match(result.prompts[0], /\.managed-skills\/\.claude\/skills\/dev\/SKILL\.md/);

  assert.match(result.prompts[0], new RegExp(head));
  assert.ok(result.prompts[0].includes(url));
  assert.doesNotMatch(result.prompts[0], /必须从头执行|\/dev --task-id/);
});

test('第一次交候选后中断，第二轮复用同一 PR 和验收', async t => {
  const result = await run(t, { interrupted: true, candidateAt: 2 });
  assert.equal(result.status, 0, result.stderr);
  assertNativeDelivery(result.prompts[0]);
  assert.doesNotMatch(result.prompts[0], /request_merge/);
  const marker = readFileSync(result.marker, 'utf8');
  assert.deepEqual(marker.match(/^task_id:.*$/gm), [`task_id: ${taskId}`]);
  assert.doesNotMatch(marker, /^step_/m);
  assert.ok(result.prompts[1].includes(url));
  assertNativeDelivery(result.prompts[1]);
  assert.equal(result.hookChecks, 2);
});

test('受管 Runner 在交候选后遇到 Brain 503，恢复同一 PR 且不重复运行', async t => {
  const result = await run(t, { interrupted: true, candidateAt: 2, readErrors: [503] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.prompts.length, 2);
  assert.ok(result.prompts[1].includes(url));
  assert.ok(result.methods.every(method => method === 'GET'));
});

test('受管 Runner 遇到 GitHub 503，复核原单后仅恢复同一个 PR', async t => {
  const result = await run(t, { rejectRemote: 'once', stopAt: 3 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.prompts.length, 1);
  assert.ok(result.prompts[0].includes(url));
  const revoked = await run(t, { rejectRemote: 'once', second: { claimed_by: 'other' } });
  assert.equal(revoked.prompts.length, 0);
});

for (const [label, task, second] of [
  ['同人换领', { claimed_at: '2026-12-24T12:30:00.000Z' }, { claimed_at: '2026-12-24T12:31:00.000Z' }],
  ['认领批次改变', { claim_epoch: 'epoch-1' }, { claim_epoch: 'epoch-2' }],
  ['租期消失', { lease_until: '2099-12-24T12:30:00.000Z' }, {}],
  ['分支消失', {}, { payload: { current_run_id: runId, repo: 'cecelia' } }],
]) {
  test(`受管 Runner 遇到 GitHub 503 后发现${label}，不再查询 PR 或启动模型`, async t => {
    const result = await run(t, { rejectRemote: 'once', stopAt: 3, first: { task }, second });
    assert.equal(result.prompts.length, 0);
    assert.equal(result.github.length, 1);
    assert.notEqual(result.status, 0);
  });
}

for (const options of [{ native: {} }, {}, { workspace: true }, { legacy: true, output: 'Quota exceeded' }]) {
  test(`原生 Codex 正常返回时不因缺少结单记录重新调用模型 ${JSON.stringify(options)}`, async t => {
    const result = await run(t, { stopAt: Infinity, ...options });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /coding_delivery_unconfirmed/);
    assert.equal(result.prompts.length, 1);
    assert.ok(result.methods.every(method => method === 'GET'));
  });
}

test('受管 Runner 重试耗尽停机，不直接改写调度方原单状态', async t => {
  const result = await run(t, { stopAt: Infinity, interrupted: true });
  assert.notEqual(result.status, 0);
  assert.equal(result.prompts.length, 2);
  assert.ok(result.methods.every(method => method === 'GET'), result.methods.join(','));
});

test('受管 Runner 读回过期租期或权限错误即停机', async t => {
  for (const options of [{ second: { lease_until: '2020-01-01T00:00:00.000Z' } }, { readErrors: [403] }]) {
    const result = await run(t, options);
    assert.notEqual(result.status, 0);
    assert.equal(result.prompts.length, 1);
    assert.deepEqual(result.methods, ['GET', 'GET', 'GET']);
  }
});

test('非受管 Runner 的账号池耗尽也消耗重试预算', async t => {
  const result = await run(t, { legacy: true, quota: true, stopAt: Infinity });
  assert.notEqual(result.status, 0);
  assert.equal(result.prompts.length, 2);
});

test('非受管 Runner 在原单改派、暂停、取消后不再启动下一轮', async t => {
  for (const second of [{ claimed_by: 'other' }, { status: 'paused' }, { status: 'cancelled' }]) {
    const result = await run(t, { legacy: true, second });
    assert.equal(result.prompts.length, 1);
    assert.deepEqual(result.methods, ['GET', 'GET', 'GET']);
  }
});

test('错提交、跨仓、GitHub 未知时不会让模型另开 PR 或修错分支', async t => {
  for (const options of [{ remote: { headRefOid: '0'.repeat(40) } }, { remote: { isCrossRepository: true } }, { rejectRemote: true }]) {
    const result = await run(t, options);
    assert.notEqual(result.status, 0);
    assert.equal(result.prompts.length, 0);
    assert.match(result.stderr, /coding_pr_resume_unconfirmed/);
  }
});

test('首次 Brain 503 后只有确认原运行才可恢复', async t => {
  const first = { http: 503 };
  const recovered = await run(t, { first, stopAt: 3 });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.prompts.length, 1);
  assert.ok(recovered.prompts[0].includes(url));
  const lost = await run(t, { first, second: { claimed_by: 'other' } });
  assert.notEqual(lost.status, 0);
  assert.equal(lost.prompts.length, 0);
});

test('首次原单未确认不执行，已终态直接收尾', async t => {
  for (const first of [{ http: 503, offline: true, task: { result: {} } }, { raw: ' \n' }, { task: { id: 'other', result: {} } }, { task: { lease_until: '2020-01-01T00:00:00.000Z', result: {} } }]) {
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

test('前置终态读回保留同任务其他运行的标记', async t => {
  const otherRun='d00dbb8a-2b1c-41d5-8ec9-01aa26016b33';
  const marker=`dev\nbranch: ${branch}\nsession_id: CODEX_${taskId}\ntask_id: ${taskId}\nrun_id: ${otherRun}\n`;
  const result=await run(t,{native:{marker,existingLock:marker},first:{task:{status:'cancelled'}}});
  assert.equal(result.status,0,result.stderr);assert.equal(result.prompts.length,0);
  assert.equal(readFileSync(result.original,'utf8'),marker);assert.equal(readFileSync(result.lockPath,'utf8'),marker);
});

test('受管恢复前暂停、改派或换运行批次均停止，不再发起第二轮', async t => {
  for (const second of [{ status: 'paused' }, { claimed_by: 'other' }, { payload: { branch, current_run_id: 'new' } }]) {
    const result = await run(t, { second });
    assert.equal(result.prompts.length, 1);
    assert.match(result.stderr, /coding_managed_binding_lost/);
  }
});

test('同版 Cecelia 的真实 Git 分支只写任务和会话身份，保留已有工作树锁', async t => {
  const existingLock = JSON.stringify({ task_id: taskId, branch, owner_session: 'private' });
  const result = await run(t, { native: { existingLock }, interrupted: true, candidateAt: 2 });
  assert.equal(result.status, 0, result.stderr);
  const marker = readFileSync(result.marker, 'utf8');
  assert.doesNotMatch(marker, /^step_/m);
  assert.ok(marker.includes(`task_id: ${taskId}\n`));
  assert.ok(marker.includes(`session_id: CODEX_${taskId}\n`));
  assert.ok(marker.includes(`branch: ${branch}\n`));
  assert.equal(readFileSync(result.lockPath, 'utf8'), existingLock);
  assert.ok(result.prompts[1].includes(url));
});

test('两端同为上一版时仍使用原生交付', async t => {
  const result = await run(t, { stopAt: 2, native: { lock: previous, release: previous } });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(readFileSync(result.marker, 'utf8'), /^step_/m);
});

test('不同来源、发行和受管产品均不由 Runner 分配研发阶段', async t => {
  const legacy = { ...lock, revision: '4acb79083ed8a43b3097c2dd9e2ae5df8e2a8df0' };
  const wrongLoader = { ...lock, loader_sha256: '0'.repeat(64) };
  for (const native of [
    { lock: previous }, { release: previous }, { lock: wrongLoader, release: wrongLoader },
    { lock: legacy }, { release: legacy }, { lock: legacy, release: legacy },
    { payload: { base_repo: 'perfectuser21/zenithjoy-workspace' } },
    { payload: { repo: 'other' } }, { payload: { branch: undefined } },
    { branch: 'cp-other' }, { origin: 'https://github.com/other/cecelia.git' },
    { env: { POTETO_WORKSPACE_MANAGED: '1' } }, { env: { POTETO_TOONFLOW_MANAGED_BASE: head } },
  ]) {
    const result = await run(t, { native, candidateAt: Infinity, stopAt: 2 });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(readFileSync(result.marker, 'utf8'), /^step_/m, JSON.stringify(native));
  }
});

test('新发行恢复旧任务时原标记逐字保留', async t => {
  const marker = `dev\nbranch: ${branch}\ntask_id: ${taskId}\nstep_4_ship: done\n`;
  const result = await run(t, { stopAt: 2, native: { marker } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(result.marker, 'utf8'), marker);
  assert.equal(readFileSync(result.original, 'utf8'), marker);
});
