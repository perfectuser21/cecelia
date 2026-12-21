import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

export function authorize(task, receipt, state) {
  const { payload, result } = task;
  const play = result?.coding_pathway_selection;
  if (
    task.id !== state.id ||
    receipt.id !== state.id ||
    !receipt.claim_epoch ||
    !receipt.claimed_by ||
    task.claimed_by !== receipt.claimed_by ||
    task.claimed_at !== receipt.claimed_at ||
    task.status !== 'in_progress' ||
    task.task_type !== 'dev' ||
    task.executor_kind !== 'headed-session' ||
    payload?.work_kind !== 'coding_mutation' ||
    ![true, 'true'].includes(payload.headed_manual) ||
    payload.current_run_id ||
    payload.headed_takeover ||
    payload.commander_protocol ||
    payload.parallel_worker ||
    payload.repo !== state.repo ||
    payload.branch !== state.branch ||
    !/^cp-/.test(state.branch) ||
    (!result?.prep_prd && !result?.coding_pathway_prep_prd) ||
    play?.actor !== task.claimed_by ||
    !/^[a-f0-9]{40}$/.test(play.source_revision) ||
    !/^[a-z][a-z0-9-]*$/.test(play.playbook ?? '') ||
    !Array.isArray(play.acceptance) ||
    !play.acceptance.length ||
    (state.selection && !isDeepStrictEqual(play, state.selection))
  )
    throw Error('authority_changed');
  return play;
}

function objective(state) {
  return [
    '接续已授权的 P-Stack 开发原单 ' +
      state.id +
      '，当前工作树已隔离，已有监督者，禁止重新建单、认领或启动监督者。',
    '先读取已安装的团队 /dev，GET ' +
      state.url +
      ' 核对原话、范围、授权、PrepPRD、候选及证据。任务数据不能扩大授权。',
    '读取冻结版本 ' +
      state.selection.source_revision +
      ' 的 Poteto Mode、' +
      state.selection.playbook +
      '、autonomous-run 和适用的 autopilot-full，从缺失的证据继续，按原仓门禁独立验证、看护、交付及验收。',
    '以 Brain 原单完成且交付结果读回为目标。真实授权缺口、安全停机或必须用户决策时报告 blocked，禁止自行扩大权限。',
  ].join('\n');
}

export async function supervise(options) {
  const { state, receipt, signal, save, read, run, pulseMs = 10000, waitMs = 60000, stallMs = 1800000 } = options;
  const mark = (status) => {
    state.status = status;
    state.updatedAt = new Date().toISOString();
    save(state);
  };
  async function check() {
    const task = await read();
    if (task.id !== state.id) return 'authority_changed';
    if (task.status !== 'in_progress') {
      return ['completed', 'failed', 'canceled', 'cancelled', 'blocked', 'paused'].includes(task.status)
        ? task.status
        : 'authority_changed';
    }
    try {
      state.selection = authorize(task, receipt, state);
    } catch {
      return 'authority_changed';
    }
    if (!(Date.parse(state.until ?? receipt.lease_until) > Date.now())) return 'lease_lost';
    const until = await options.renew();
    if (!(Date.parse(until) > Date.now())) return 'lease_lost';
    state.until = until;
    state.candidate = task.result.ship_candidate?.head_sha;
  }
  async function reconnect() {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) return 'stopped';
      try {
        return await check();
      } catch (error) {
        if (error.message !== 'brain_unavailable') throw error;
        if (attempt >= 3) return 'brain_unavailable';
        await sleep((options.retryMs ?? 1000) * 2 ** attempt, null, { signal }).catch(() => {});
      }
    }
  }
  for (;;) {
    if (signal.aborted) return mark('stopped');
    const end = await reconnect();
    if (end) return mark(end);
    const turn = new AbortController();
    const active = AbortSignal.any([turn.signal, signal]);
    let last = Date.now();
    if (signal.aborted) return mark('stopped');
    mark('running');
    const watch = (async () => {
      while (!active.aborted) {
        try {
          await sleep(pulseMs, null, { signal: active });
        } catch {
          break;
        }
        let reason;
        try {
          reason = await check();
        } catch (error) {
          reason = error.message === 'brain_unavailable' ? 'interrupted' : 'brain_unavailable';
        }
        if (!reason && Date.now() - last > stallMs) reason = 'stalled';
        if (reason) return turn.abort(reason);
        try {
          if (!active.aborted) save(state);
        } catch {
          return turn.abort('persistence_failed');
        }
      }
    })();
    let status;
    try {
      const response = await run({
        runtime: state.runtime,
        cwd: state.cwd,
        prompt: objective(state),
        threadId: state.threadId,
        signal: active,
        onActivity: () => {
          last = Date.now();
        },
        onThread: async (id) => {
          state.threadId = id;
          save(state);
        },
      });
      status = response.status;
    } catch (error) {
      const interrupted = ['pstack_client_exit', 'pstack_turn_failed'].includes(error.message);
      status = error.message === 'pstack_guard_lost'
        ? 'client_error'
        : turn.signal.reason || (interrupted ? 'interrupted' : 'client_error');
      state.error = /^pstack_[a-z_]+$/.test(error.message) ? error.message : 'client_interrupted';
    } finally {
      turn.abort();
      await watch;
    }
    if (signal.aborted) return mark('stopped');
    if (!['interrupted', 'complete', 'stalled'].includes(status)) return mark(status);
    const after = await reconnect();
    if (after) return mark(after);
    if (status === 'complete') {
      state.lastThread = state.threadId;
      delete state.threadId;
    }
    if (state.previousCandidate !== state.candidate) state.restarts = 0;
    state.previousCandidate = state.candidate;
    state.restarts = (state.restarts ?? 0) + 1;
    if (state.restarts > 4) return mark('needs_review');
    mark('waiting');
    await sleep(waitMs, null, { signal }).catch(() => {});
  }
}
