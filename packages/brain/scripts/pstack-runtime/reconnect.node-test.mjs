import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function scenario(t, setup, mode) {
  let switches = 0;
  let stoppedPid;
  let seenPid;
  const mixed = mode === 'mixed';
  const count = mode === 'limit' ? 9 : 5;
  const { cli, cwd, home, env, id, owners } = await setup(t, false, (req, res, data, task) => {
    if (req.url === '/api/brain/health') {
      res.end(
        JSON.stringify({
          status: 'healthy',
          timestamp: new Date().toISOString(),
          uptime_seconds: mode === 'stale' ? 3600 : 0,
          git_sha: (mode === 'unchanged' ? 10 : switches + 10).toString(16).padStart(40, '1'),
        }),
      );
      return true;
    }
    if (stoppedPid) {
      assert.throws(() => process.kill(stoppedPid, 0), { code: 'ESRCH' });
      stoppedPid = undefined;
      if (mode === 'revoked') task.claimed_by = 'other';
    }
    if (switches && ['outage', 'stop'].includes(mode)) {
      res.destroy();
      return true;
    }
    if (switches && mode === 'forged' && req.url.endsWith('/heartbeat')) {
      res.end(JSON.stringify({ ok: true, pstack_owner: 'other' }));
      return true;
    }
    if (mode === 'client' || !existsSync(join(cwd, 'events'))) return;
    const starts = events();
    if (seenPid !== starts.at(-1).pid) {
      seenPid = starts.at(-1).pid;
      return;
    }
    if (starts.length > switches + Number(mixed) && req.url.endsWith('/heartbeat') === mixed) {
      if (switches === count) {
        task.status = 'completed';
        return;
      }
      switches++;
      stoppedPid = starts.at(-1).pid;
      res.destroy();
      return true;
    }
  });
  function events() {
    return readFileSync(join(cwd, 'events'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }
  env.PSTACK_RUNTIME = 'codex';
  env.PSTACK_CODEX_BIN = join(home, 'codex');
  writeFileSync(
    env.PSTACK_CODEX_BIN,
    `#!/usr/bin/env node
const fs = require('fs');
if(process.argv.includes('--version')) console.log('codex-cli 1.0');
else require('readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(!id)return;
  if(method==='thread/goal/set') fs.writeFileSync('goal',JSON.stringify(params));
  if(method==='thread/goal/set'||method==='thread/resume')
    fs.appendFileSync('events',JSON.stringify({method,pid:process.pid,id:params.threadId})+'\\n');
  if((${mixed} && method==='thread/goal/set') || (${mode === 'client'} && ['thread/goal/set','thread/resume'].includes(method))) process.exit(2);
  const goal=fs.existsSync('goal')?JSON.parse(fs.readFileSync('goal')):null;
  console.log(JSON.stringify({id,result:{thread:{id:'original',cwd:process.cwd(),ephemeral:false},goal}}));
});
`,
    { mode: 0o700 },
  );
  const clock = join(home, 'clock.cjs');
  writeFileSync(
    clock,
    `
const timers = require('node:timers/promises');
const sleep = timers.setTimeout;
timers.setTimeout = (ms,...args) => sleep(ms >= 1000 ? 100 : ms,...args);
require('node:module').syncBuiltinESMExports();
`,
  );
  env.NODE_OPTIONS = '--require=' + clock;
  await cli('start');
  if (mode === 'stop') {
    for (let i = 0; i < 100 && !switches; i++) await sleep(50);
    await cli('stop');
  }
  const file = join(home, '.local/state/pstack', id + '.json');
  for (let i = 0; i < 1800 && existsSync(file + '.lock'); i++) await sleep(50);
  const state = JSON.parse(readFileSync(file));
  const terminal = { revoked: 'authority_changed', forged: 'lease_lost', outage: 'brain_unavailable', stop: 'stopped' };
  assert.equal(owners.size, 1);
  if (terminal[mode]) {
    assert.equal(switches, 1);
    assert.equal(state.status, terminal[mode]);
    return assert.equal(events().length, 1);
  }
  if (mode === 'client') {
    assert.equal(state.status, 'needs_review');
    assert.equal(state.restarts, 5);
    return assert.equal(events().length, 5);
  }
  assert.equal(switches, count);
  if (['unchanged', 'stale', 'limit'].includes(mode)) {
    assert.equal(state.status, 'needs_review');
    assert.equal(events().length, count);
    assert.equal(state.restarts ?? 0, mode === 'limit' ? 0 : 5);
    return;
  }
  assert.equal(state.status, 'completed');
  assert.equal(state.restarts ?? 0, Number(mixed));
  assert.equal(state.deploymentRecoveries, count);
  assert.deepEqual(
    events().map(({ method, id }) => [method, id]),
    [['thread/goal/set', 'original'], ...Array(count + Number(mixed)).fill(['thread/resume', 'original'])],
  );
}

export function reconnectTests(setup) {
  test('隔离 CLI 只为已核实的部署短断单独计数', { concurrency: 2 }, async (t) => {
    const cases = [
      'deployment',
      'unchanged',
      'stale',
      'mixed',
      'limit',
      'revoked',
      'forged',
      'outage',
      'stop',
      'client',
    ];
    await Promise.all(cases.map((mode) => t.test(mode, (child) => scenario(child, setup, mode))));
  });
}
