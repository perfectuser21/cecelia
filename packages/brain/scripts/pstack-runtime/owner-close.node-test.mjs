import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  nativeWorktreeFixture,
  WORKTREE_MANAGE,
} from '../../../../scripts/dev/__tests__/fixtures/native-worktree-fixture.mjs';

async function delivery(t, change = () => {}) {
  const f = nativeWorktreeFixture({ cecelia: true });
  t.after(f.dispose);
  const { home, repo, bin, git } = f;
  const id = randomUUID(),
    branch = 'cp-close',
    routing = randomUUID();
  const cwd = join(home, 'worktrees/cecelia', branch);
  const lock = join(cwd, '.dev-lock.' + branch);
  const remote = 'perfectuser21/cecelia';
  git('remote', 'add', 'origin', 'https://github.com/' + remote + '.git');
  writeFileSync(join(repo, '.gitignore'), '.dev-mode.*\n.dev-lock.*\nnode_modules/\n.cache/\n');
  git('commit', '-qam', 'base');
  const base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-qb', branch, cwd);
  mkdirSync(join(repo, 'node_modules/demo'), { recursive: true });
  const session = randomUUID();
  const env = {
    ...f.env,
    CLAUDE_SESSION_ID: session,
    CODEX_THREAD_ID: session,
    CECELIA_REPO: 'cecelia',
    CECELIA_TASK_ID: id,
    CECELIA_ROUTING_RECEIPT_ID: routing,
    CECELIA_BASE_SHA: base,
    PSTACK_FULL_DELIVERY: '1',
    PSTACK_RUNTIME: 'codex',
    WATCHDOG_CLAIM_RECEIPT: join(home, 'claim'),
    PSTACK_CODEX_BIN: join(bin, 'codex'),
  };
  execFileSync('bash', [WORKTREE_MANAGE, 'init-or-check'], { cwd, env });
  assert.ok(existsSync(lock));
  const claim = {
    id,
    executor_kind: 'headed-session',
    claimed_at: new Date().toISOString(),
    claimed_by: 'interactive-dev-skill',
    claim_epoch: new Date().toISOString(),
    lease_seconds: 3600,
    lease_until: new Date(Date.now() + 3600000).toISOString(),
  };
  writeFileSync(env.WATCHDOG_CLAIM_RECEIPT, JSON.stringify(claim), { mode: 0o600 });
  const task = {
    ...claim,
    status: 'in_progress',
    task_type: 'dev',
    payload: {
      headed_manual: 'true',
      work_kind: 'coding_mutation',
      repo: 'cecelia',
      branch,
      base_sha: base,
      routing_receipt_id: routing,
    },
    result: {
      coding_pathway_selection: {
        actor: claim.claimed_by,
        playbook: 'bug-fix',
        source_revision: 'a'.repeat(40),
        acceptance: ['验收'],
      },
    },
  };
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    if (req.url.endsWith('/heartbeat'))
      return res.end(
        JSON.stringify({ ...claim, ok: true, heartbeat_count: 1, pstack_owner: JSON.parse(data).pstack_owner }),
      );
    if (req.url.endsWith(id)) return res.end(JSON.stringify(task));
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  env.BRAIN_API_URL = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(
    env.PSTACK_CODEX_BIN,
    `#!/usr/bin/env node
if(process.argv.includes('--version')) console.log('codex-cli 1.0');
else require('readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(!id)return;
  if(method==='thread/goal/set') {
    require('fs').writeFileSync(process.env.HOME+'/alive',String(process.pid));
    const timer=setInterval(()=>{
      if(require('fs').existsSync(process.env.HOME+'/done')){
        clearInterval(timer);
        console.log(JSON.stringify({id,result:{goal:{...params,status:'complete'}}}));
      }
    },30);
    return;
  }
  console.log(JSON.stringify({id,result:{thread:{id:'thread',cwd:process.cwd(),ephemeral:false}}}));
});
`,
    { mode: 0o700 },
  );
  const entry = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const cli = async (action) =>
    JSON.parse((await promisify(execFile)(process.execPath, [entry, action, id], { cwd, env, timeout: 30000 })).stdout);
  t.after(async () => {
    if (existsSync(cwd)) await cli('stop').catch(() => {});
  });
  assert.equal((await cli('start')).status, 'running');
  for (let i = 0; i < 200 && !existsSync(join(home, 'alive')); i++) await sleep(50);
  const pid = Number(readFileSync(join(home, 'alive')));
  git('-C', cwd, 'commit', '-q', '--allow-empty', '-m', 'candidate');
  const head = git('-C', cwd, 'rev-parse', 'HEAD');
  git('merge', '--ff-only', branch);
  const url = 'https://github.com/' + remote + '/pull/42';
  const receipt = { task_id: id, actor: claim.claimed_by, repo: remote, head_sha: head, pr_number: 42, pr_url: url };
  Object.assign(task.result, {
    merged: true,
    pr_state: 'MERGED',
    pr_url: url,
    ship_candidate: { ...receipt, branch },
    ship_terminal: { ...receipt, merge_sha: head, pending_criteria: [], pr_state: 'MERGED' },
    handoff: { task_id: id, verdict: 'PASS', not_done: [] },
  });
  Object.assign(task, { status: 'completed', claimed_by: null, claimed_at: null });
  const pr = {
    number: 42,
    html_url: url,
    merged: true,
    merged_at: '2020-01-01T00:00:00Z',
    merge_commit_sha: head,
    head: { ref: branch, sha: head, repo: { full_name: remote } },
    base: { ref: 'main', repo: { full_name: remote } },
  };
  change({ ...f, task, pr, cwd, lock, branch });
  for (const [name, data] of [
    ['curl', task],
    ['gh', pr],
  ]) {
    writeFileSync(join(bin, name), "#!/bin/sh\necho '" + JSON.stringify(data) + "'\n", { mode: 0o755 });
  }
  writeFileSync(join(home, 'done'), '');
  let state;
  for (let i = 0; i < 300; i++) {
    await sleep(100);
    state = await cli('status');
    if (!state.running) break;
  }
  assert.equal(state.running, false);
  assert.equal(state.status, 'completed');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  return { ...f, cwd, lock, branch, head, state };
}

test('受监督交付归还原锁，已有入口回收一次并保留分支', async (t) => {
  const { run, cwd, lock, branch, head, git, base, state } = await delivery(t);
  assert.equal(existsSync(lock), false, '结单后开发锁仍在 ' + JSON.stringify(state));
  const cleanup = () => run('bash', [WORKTREE_MANAGE, 'cleanup'], { CLEANUP_LOCK_DIR: join(base, 'cleanup') });
  const first = cleanup();
  assert.equal(existsSync(cwd), false, first.stdout + first.stderr);
  assert.equal(cleanup().status, 0);
  assert.equal(git('rev-parse', branch), head);
});
