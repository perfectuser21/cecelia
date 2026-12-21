import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeClient, runClient } from './adapter.mjs';

function setup(t, runtime = 'codex', mode = 'normal') {
  const cwd = mkdtempSync(join(tmpdir(), 'pstack-runtime-'));
  const key = 'PSTACK_' + runtime.toUpperCase() + '_BIN';
  const prior = process.env[key];
  process.env[key] = join(cwd, 'cli');
  t.after(() => {
    if (prior) process.env[key] = prior;
    else delete process.env[key];
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(
    process.env[key],
    `#!/usr/bin/env node
const mode='${mode}', runtime='${runtime}';
if (process.env.PSTACK_PROBE_SECRET) process.exit(11);
if (process.argv.includes('--version')) {
  console.log(runtime==='codex'?'codex-cli 0.178.0':'2026.01.01');
} else if(process.argv.includes('--help')) {
  console.log(mode==='grok'?'Grok Build TUI':'Cursor Agent --resume --print --output-format create-chat');
} else if(process.argv.includes('status')) {
  if (process.argv.slice(2).join(' ') !== 'status --format json') process.exit(14);
  if (mode === 'locked') { console.error('private details'); process.exit(1); }
  console.log(JSON.stringify({status:'authenticated',isAuthenticated:true,
    userInfo:mode === 'offline' ? undefined : {userId:'fixture'}}));
} else if(process.argv.includes('create-chat')) {
  console.log('chat-1');
  setInterval(()=>{},1000);
} else if(runtime==='cursor') {
  if (!require('node:fs').existsSync('saved') || !process.argv.includes('--resume')) process.exit(8);
  console.log(JSON.stringify({type:'result',session_id:'chat-1',result:'done',is_error:false}));
} else {
  const thread={id:'thread-1',ephemeral:false,cwd:process.cwd()};
  const goal={threadId:thread.id,objective:'finish',status:'active'};
  const send=x=>console.log(JSON.stringify(x));
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line);
    require('node:fs').appendFileSync('trace',method+'\\n');
    if (id==null) return;
    if (method==='thread/goal/set' && !require('node:fs').existsSync('saved')) process.exit(9);
    if (method==='thread/goal/get' && mode==='drift') goal.objective='other';
    send({id,result:{thread,goal}});
    if (['thread/goal/set','thread/resume'].includes(method)){
      if (mode==='guard-lost') {
        const pid = process.ppid;
        const command = require('node:child_process').execFileSync('ps', ['-p', String(pid), '-o', 'command='], {encoding:'utf8'});
        if (pid > 1 && command.includes('/guard.mjs') && command.includes(process.argv[1])) process.kill(pid, 'SIGKILL');
        process.exit(7);
      }
      if (mode==='crash') process.exit(7);
      if (mode==='permission') return send({id:55,method:'item/commandExecution/requestApproval',params:{threadId:thread.id}});
      if (mode==='wait') return;
      goal.status='complete';
      send({method:'item/completed',params:{threadId:thread.id,item:{type:'agentMessage',text:'done'}}});
      send({method:'turn/completed',params:{threadId:thread.id,turn:{status:'completed'}}});
    }
  });
}
`,
    { mode: 0o700 },
  );
  return { runtime, cwd, prompt: 'finish', onThread: async (id) => writeFileSync(join(cwd, 'saved'), id) };
}

test('先持久化线程再激活目标，重连只恢复原线程一次', async (t) => {
  const opts = setup(t);
  const outcome = await runClient(opts);
  assert.equal(outcome.text, 'done');
  await runClient({ ...opts, threadId: outcome.threadId });
  const log = readFileSync(join(opts.cwd, 'trace'), 'utf8').split('\n');
  for (const method of ['thread/start', 'thread/goal/set', 'thread/resume']) {
    assert.equal(log.filter((item) => item === method).length, 1);
  }
  assert.ok(!log.includes('turn/start'));
});
test('拒绝恢复目标不符的线程', async (t) => {
  const opts = setup(t, 'codex', 'drift');
  await assert.rejects(runClient({ ...opts, threadId: 'thread-1' }), /goal/);
  assert.doesNotMatch(readFileSync(join(opts.cwd, 'trace'), 'utf8'), /thread\/resume/);
});
test('子进程意外退出不能算完成', async (t) => {
  await assert.rejects(runClient(setup(t, 'codex', 'crash')), /exit/);
});
test('中途停止后等待客户端退出', async (t) => {
  const ctl = new AbortController();
  const opts = setup(t, 'codex', 'wait');
  await assert.rejects(
    runClient({
      ...opts,
      signal: ctl.signal,
      onThread: (id) => {
        opts.onThread(id);
        setTimeout(() => ctl.abort(), 100);
      },
    }),
    { name: 'AbortError' },
  );
});
test('Cursor 先保存聊天标识，再使用该标识运行', async (t) => {
  const opts = setup(t, 'cursor');
  const outcome = await runClient(opts);
  assert.equal(outcome.threadId, 'chat-1');
  assert.equal(outcome.text, 'done');
});
test('拒绝非 Cursor 客户端', async (t) => {
  setup(t, 'cursor', 'grok');
  await assert.rejects(probeClient('cursor'), /cursor/);
});
test('不得将宿主凭据传入客户端，也不得代替用户批准', async (t) => {
  process.env.PSTACK_PROBE_SECRET = 'fixture';
  t.after(() => {
    delete process.env.PSTACK_PROBE_SECRET;
  });
  await assert.rejects(runClient(setup(t, 'codex', 'permission')), /authorization_required/);
});
test('线程保存失败不允许目标激活', async (t) => {
  const opts = setup(t);
  opts.onThread = async () => {
    throw Error('save_failed');
  };
  await assert.rejects(runClient(opts), /save_failed/);
  assert.doesNotMatch(readFileSync(join(opts.cwd, 'trace'), 'utf8'), /thread\/goal\/set/);
});

for (const mode of ['locked', 'offline']) {
  test('Cursor 认证无法确认时拒绝创建或恢复会话 ' + mode, async (t) => {
    const opts = setup(t, 'cursor', mode);
    for (const threadId of [undefined, 'chat-1']) {
      await assert.rejects(runClient({ ...opts, threadId }), { message: 'pstack_cursor_auth_unavailable' });
    }
    assert.throws(() => readFileSync(join(opts.cwd, 'saved')), { code: 'ENOENT' });
  });
}

test('守护进程被杀时禁止当作普通客户端中断重试', async (t) => {
  await assert.rejects(runClient(setup(t, 'codex', 'guard-lost')), /pstack_guard_lost/);
});
