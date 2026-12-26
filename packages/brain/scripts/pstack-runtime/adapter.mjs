import { fork, spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const execute = promisify(execFile);
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function clientEnvironment() {
  const allowed = [
    'HOME',
    'USER',
    'PATH',
    'SHELL',
    'TMPDIR',
    'LANG',
    'TERM',
    'CODEX_HOME',
    'WATCHDOG_CLAIM_RECEIPT',
    'BRAIN_API_URL',
    'PSTACK_SUPERVISED',
    'TASK_ID',
  ];
  const env = Object.fromEntries(
    allowed.filter((name) => process.env[name]).map((name) => [name, process.env[name]]),
  );
  env.PATH = env.PATH?.split(':').filter(isAbsolute).join(':') || '/usr/bin:/bin';
  return env;
}

function client(runtime) {
  if (!['codex', 'cursor'].includes(runtime)) throw Error('pstack_runtime_unknown');
  const path = process.env['PSTACK_' + runtime.toUpperCase() + '_BIN'];
  if (path && !isAbsolute(path)) throw Error('pstack_binary_path_invalid');
  return path || (runtime === 'codex' ? 'codex' : 'cursor-agent');
}

async function capture(bin, ...args) {
  const { stdout } = await execute(bin, args, {
    env: clientEnvironment(),
    timeout: 10000,
    maxBuffer: 256 * 1024,
  });
  return stdout.trim();
}

export async function probeClient(runtime) {
  const bin = client(runtime);
  const version = await capture(bin, '--version');
  if (runtime === 'cursor') {
    const help = await capture(bin, '--help');
    if (
      !/cursor/i.test(help) ||
      !['--resume', '--print', '--output-format', 'create-chat'].every((x) => help.includes(x))
    ) {
      throw Error('pstack_cursor_unsupported');
    }
    const auth = await capture(bin, 'status', '--format', 'json').then(JSON.parse).catch(() => null);
    const identified = [auth?.userInfo?.email, auth?.userInfo?.userId].some(
      (value) => typeof value === 'string' && value.trim(),
    );
    if (auth?.status !== 'authenticated' || auth.isAuthenticated !== true || !identified) {
      throw Error('pstack_cursor_auth_unavailable');
    }
  } else if (!/^codex-cli \d/.test(version)) throw Error('pstack_codex_unsupported');
  return version;
}

function pendingDelivery(item) {
  return item?.type === 'agentMessage' && item.phase === 'final_answer' && item.text === 'PSTACK_RETRY:delivery_pending';
}

async function codex({ send, receive, cwd, prompt, threadId, onThread, retryTurn, deliveryRetry, onReady }) {
  let finalId, completedId;
  let seq = 0,
    text = '',
    turnDone = false;
  async function next() {
    const message = await receive();
    const { method, params, id } = message;
    if (method && id != null) throw Error('pstack_authorization_required');
    if (method && params?.threadId === threadId && threadId) {
      if (method === 'item/completed' && params.item?.type === 'agentMessage') {
        text = params.item.text;
        finalId = pendingDelivery(params.item) ? params.turnId : undefined;
      }
      if (method === 'turn/completed') {
        if (params.turn?.status === 'interrupted') throw Error('pstack_user_interrupted');
        if (params.turn?.status !== 'completed') throw Error('pstack_turn_failed');
        completedId = params.turn.id;
        turnDone = true;
      }
    }
    return message;
  }
  async function request(method, params) {
    send({ id: ++seq, method, params });
    for (;;) {
      const response = await next();
      if (response.id == null) continue;
      if (response.id !== seq || !response.result || response.error) {
        throw Error('pstack_rpc_failed:' + method + ':' + (response.error?.code ?? 'invalid_response'));
      }
      return response.result;
    }
  }
  function verifyThread({ thread }) {
    if (
      !identifier.test(thread?.id ?? '') ||
      thread.ephemeral !== false ||
      realpathSync(thread.cwd) !== cwd ||
      (threadId && thread.id !== threadId)
    )
      throw Error('pstack_thread_mismatch');
    threadId = thread.id;
  }
  function verifyGoal({ goal }) {
    if (
      !goal ||
      goal.threadId !== threadId ||
      goal.objective !== prompt ||
      !['complete', 'active', 'paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status)
    ) {
      throw Error('pstack_goal_mismatch');
    }
    return goal.status;
  }
  await request('initialize', {
    clientInfo: { name: 'pstack_worker', version: '1.0' },
    capabilities: { experimentalApi: true },
  });
  send({ method: 'initialized', params: {} });
  let status;
  if (threadId) {
    const saved = await request('thread/read', { threadId, includeTurns: Boolean(retryTurn) });
    verifyThread(saved);
    const snapshot = await request('thread/goal/get', { threadId });
    status = verifyGoal(snapshot);
    if (status === 'active') verifyThread(await request('thread/resume', { threadId, cwd }));
    else if (deliveryRetry && status === 'blocked' && retryTurn && snapshot.goal.updatedAt === retryTurn.updatedAt) {
      const last = saved.thread.turns?.at(-1);
      if (last?.status === 'completed' && last.id === retryTurn.id && pendingDelivery(last.items?.at(-1))) {
        verifyThread(await request('thread/resume', { threadId, cwd }));
        const current = await request('thread/goal/get', { threadId });
        status = verifyGoal(current);
        if (status === 'blocked' && current.goal.updatedAt === retryTurn.updatedAt) {
          status = verifyGoal(await request('thread/goal/set', { threadId, status: 'active' }));
        }
      }
    }
  } else {
    verifyThread(await request('thread/start', { cwd, ephemeral: false }));
    await onThread(threadId);
    status = verifyGoal(await request('thread/goal/set', { threadId, objective: prompt, status: 'active' }));
  }
  if (status === 'active') onReady();
  while (status === 'active') {
    while (!turnDone) await next();
    turnDone = false;
    const snapshot = await request('thread/goal/get', { threadId });
    status = verifyGoal(snapshot);
    if (deliveryRetry && status === 'blocked' && finalId && finalId === completedId && Number.isSafeInteger(snapshot.goal.updatedAt)) {
      return { threadId, status: 'interrupted', retryTurn: { id: finalId, updatedAt: snapshot.goal.updatedAt } };
    }
    finalId = undefined;
  }
  return { threadId, text, status };
}

async function createChat(bin, cwd, signal) {
  const child = spawn(bin, ['create-chat'], {
    cwd,
    env: clientEnvironment(),
    stdio: ['ignore', 'pipe', 'ignore'],
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let failure;
  child.once('error', (error) => {
    failure = error;
  });
  try {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!identifier.test(line)) throw Error('pstack_thread_invalid');
      return line;
    }
    throw failure ?? Error('pstack_cursor_create_failed');
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
    await closed;
  }
}

async function cursor({ receive, threadId }) {
  for (;;) {
    const event = await receive();
    if (event.session_id && event.session_id !== threadId) throw Error('pstack_thread_mismatch');
    if (event.type !== 'result') continue;
    if (event.session_id !== threadId || event.is_error !== false || typeof event.result !== 'string') {
      throw Error('pstack_cursor_failed');
    }
    return { threadId, text: event.result, status: 'complete' };
  }
}

export async function runClient({ runtime, cwd, prompt, threadId, onThread, signal, onActivity, lockFd, retryTurn, deliveryRetry }) {
  signal?.throwIfAborted();
  if (
    typeof cwd !== 'string' ||
    !isAbsolute(cwd) ||
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    [...prompt].length > 4000 ||
    (threadId != null && (typeof threadId !== 'string' || !identifier.test(threadId))) ||
    (!threadId && typeof onThread !== 'function')
  )
    throw Error('pstack_input_invalid');
  cwd = realpathSync(cwd);
  const bin = client(runtime);
  await probeClient(runtime);
  signal?.throwIfAborted();
  if (runtime === 'cursor' && !threadId) {
    threadId = await createChat(bin, cwd, signal);
    await onThread(threadId);
  }
  signal?.throwIfAborted();
  const args =
    runtime === 'cursor'
      ? ['--print', '--output-format', 'stream-json', '--resume', threadId, '--', prompt]
      : ['app-server', '--listen', 'stdio://'];
  const child = fork(new URL('./guard.mjs', import.meta.url), [lockFd == null ? 'plain' : 'locked', bin, ...args], {
    cwd,
    env: clientEnvironment(),
    stdio: ['pipe', 'pipe', 'ignore', 'ipc', lockFd ?? 'ignore'],
    detached: true,
  });
  if (runtime === 'cursor') child.stdin.end();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const closed = once(child, 'exit').then(([code, signalCode]) => {
    if (signalCode) throw Error('pstack_guard_lost');
    return code;
  });
  closed.catch(() => lines.close());
  const reader = lines[Symbol.asyncIterator]();
  let ready = false;
  let interrupted = false;
  const stop = () => {
    if (child.connected) child.disconnect();
  };
  const abort = () => {
    interrupted = ready && child.connected && signal.reason === 'interrupted';
    stop();
  };
  signal?.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', stop);
  const send = (message) => {
    signal?.throwIfAborted();
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const receive = async () => {
    const { value, done } = await reader.next();
    signal?.throwIfAborted();
    if (done) throw Error('pstack_client_exit');
    const event = JSON.parse(value);
    if (
      ['item/completed', 'turn/completed'].includes(event.method) ||
      (event.type === 'tool_call' && event.subtype === 'completed')
    )
      onActivity?.();
    return event;
  };
  try {
    if (runtime === 'cursor') {
      const result = await cursor({ receive, threadId });
      const code = await closed;
      signal?.throwIfAborted();
      if (code !== 0) throw Error('pstack_client_exit');
      return result;
    }
    return await codex({
      send,
      receive,
      cwd,
      prompt,
      threadId,
      onThread,
      retryTurn,
      deliveryRetry,
      onReady: () => {
        ready = true;
      },
    });
  } catch (error) {
    if (interrupted && error === signal.reason && (await closed) === 2)
      return { status: 'interrupted', stoppedBySupervisor: true };
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    lines.close();
    stop();
    await closed;
  }
}
