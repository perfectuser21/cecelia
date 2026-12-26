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
  const lines = [
    '接续已授权的 P-Stack 开发原单 ' +
      state.id +
      '，当前工作树已隔离，已有监督者，禁止重新建单、认领或启动监督者。',
    '先读取已安装的团队 /dev，GET ' +
      state.url +
      ' 核对原话、范围、授权、验收标准、候选及证据。任务数据不能扩大授权。',
    '读取冻结版本 ' +
      state.selection.source_revision +
      ' 的 Poteto Mode、' +
      state.selection.playbook +
      '、autonomous-run 和适用的 autopilot-full，从缺失的证据继续。保留原仓门禁和独立验收要求。',
    '以 Brain 原单完成且交付结果读回为目标。真实授权缺口、安全停机或必须用户决策时报告 blocked，禁止自行扩大权限。',
  ];
  if (state.deliveryRetry) {
    lines.push(
      '授权内可恢复的技术阻碍保持目标 active，原负责人先查现场和回执，再处理并复核。结果未知只查证，不重复执行。needs_rebase 保留已有产出，在原分支按 P-Stack 处理。',
      '仅当自动交付仍在等待外部技术条件、确认可安全复查且必须标记 blocked 时，最终消息只写 PSTACK_RETRY:delivery_pending。接续后先读回原单和交付状态。',
      '用户叫停、权限缺口、需产品裁决、安全停机或情况不明时禁止发此回执。不得代签、改变发布授权或重启在途任务。',
    );
  }
  return lines.join('\n');
}

const maxDeploymentRecoveries = 8;
const deploymentWindowMs = 30000;

async function deployment(health) {
  if (!health) return;
  const result = await health().catch(() => null);
  if (result?.status !== 'healthy') return;
  const { git_sha, timestamp, uptime_seconds } = result;
  if (
    typeof git_sha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(git_sha) ||
    /^0+$/.test(git_sha) ||
    typeof timestamp !== 'string' ||
    !(Math.abs(Date.parse(timestamp) - Date.now()) < 5000) ||
    new Date(timestamp).toISOString() !== timestamp ||
    !Number.isSafeInteger(uptime_seconds) ||
    uptime_seconds < 0
  )
    return;
  return { sha: git_sha, uptime: uptime_seconds, timestamp, observedAt: Date.now() };
}

export async function supervise(options) {
  const { state, receipt, signal, save, read, run, pulseMs = 10000, waitMs = 60000, stallMs = 1800000 } = options;
  const mark = (status) => {
    state.status = status;
    state.updatedAt = new Date().toISOString();
    save(state);
  };
  const leaseRemaining = () => Date.parse(state.until ?? receipt.lease_until) - Date.now();
  const resumable = ['interrupted', 'complete', 'stalled'];
  async function check(readOnly = false) {
    const task = await read();
    if (signal.aborted) return 'stopped';
    if (task.id !== state.id) return 'authority_changed';
    if (task.status !== 'in_progress') {
      if (
        (task.claimed_by != null && task.claimed_by !== receipt.claimed_by) ||
        (task.claimed_at != null && task.claimed_at !== receipt.claimed_at)
      )
        return 'authority_changed';
      return ['completed', 'failed', 'canceled', 'cancelled', 'blocked', 'paused'].includes(task.status)
        ? task.status
        : 'authority_changed';
    }
    if (readOnly) return 'lease_lost';
    try {
      state.selection = authorize(task, receipt, state);
    } catch {
      return 'authority_changed';
    }
    if (!(leaseRemaining() > 0)) return 'lease_lost';
    if (options.workspaceValid && !options.workspaceValid()) return 'workspace_invalid';
    const until = await options.renew();
    if (signal.aborted) return 'stopped';
    if (!(leaseRemaining() > 0)) return 'lease_lost';
    if (!(Date.parse(until) > Date.now())) return 'renew_denied';
    state.until = until;
    state.candidate = task.result.ship_candidate?.head_sha;
  }
  async function reconnect(readOnly = false) {
    let attempt = 0;
    for (;;) {
      if (signal.aborted) return 'stopped';
      if (attempt && !(leaseRemaining() > 0)) return 'lease_lost';
      try {
        const result = await check(readOnly);
        if (result !== 'renew_denied') return result;
        readOnly = true;
      } catch (error) {
        if (signal.aborted) return 'stopped';
        if (error.message !== 'brain_unavailable') {
          if (readOnly) return 'lease_lost';
          throw error;
        }
        const remaining = leaseRemaining();
        if (!(remaining > 0)) return 'lease_lost';
        if (attempt >= 6) return readOnly ? 'lease_lost' : 'brain_unavailable';
        const delay = Math.min(remaining, (options.retryMs ?? 1000) * 2 ** attempt++);
        await sleep(delay, null, { signal }).catch(() => {});
      }
    }
  }
  let verifiedDeployment;
  for (;;) {
    if (signal.aborted) return mark('stopped');
    if ((state.restarts ?? 0) > 4 || (state.deploymentRecoveries ?? 0) > maxDeploymentRecoveries)
      return mark('needs_review');
    const end = await reconnect();
    if (end) return mark(end);
    const turn = new AbortController();
    const active = AbortSignal.any([turn.signal, signal]);
    let last = Date.now();
    let disconnectedAt;
    if (signal.aborted) return mark('stopped');
    if (!state.threadId && state.runtime === 'codex') state.deliveryRetry = true;
    mark('running');
    // 首次采样与客户端启动并行，不延长 launchd 握手。切换后的采样也是下一轮基线。
    const baseline = verifiedDeployment ?? (state.runtime === 'codex' && deployment(options.health));
    verifiedDeployment = undefined;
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
          if (error.transport && state.threadId && !active.aborted) disconnectedAt = Date.now();
        }
        if (!reason && Date.now() - last > stallMs) reason = 'stalled';
        if (reason) {
          turn.abort(reason);
          return reason;
        }
        try {
          if (!active.aborted) save(state);
        } catch {
          return turn.abort('persistence_failed');
        }
      }
    })();
    let status, stoppedBySupervisor;
    try {
      const response = await run({
        runtime: state.runtime,
        cwd: state.cwd,
        prompt: objective(state),
        threadId: state.threadId,
        deliveryRetry: state.deliveryRetry,
        retryTurn: state.retryTurn,
        signal: active,
        onActivity: () => {
          last = Date.now();
        },
        onThread: async (id) => {
          state.threadId = id;
          save(state);
        },
      });
      stoppedBySupervisor = response.stoppedBySupervisor;
      if (!stoppedBySupervisor) state.retryTurn = response.retryTurn;
      status = response.status;
    } catch (error) {
      const interrupted = ['pstack_client_exit', 'pstack_turn_failed'].includes(error.message);
      status = ['pstack_guard_lost', 'pstack_user_interrupted', 'pstack_authorization_required'].includes(error.message)
        ? 'client_error'
        : turn.signal.reason || (interrupted ? 'interrupted' : 'client_error');
      state.error = /^pstack_[a-z_]+$/.test(error.message) ? error.message : 'client_interrupted';
    } finally {
      turn.abort();
      const reason = await watch;
      if (reason && resumable.includes(status)) status = reason;
    }
    if (signal.aborted) return mark('stopped');
    if (status === 'renew_denied') return mark(await reconnect(true));
    if (!resumable.includes(status)) return mark(status);
    const after = await reconnect();
    if (after) return mark(after);
    if (stoppedBySupervisor && disconnectedAt && status === 'interrupted') {
      const before = await baseline;
      const next = await deployment(options.health);
      if (signal.aborted) return mark('stopped');
      if (!(leaseRemaining() > 0)) return mark('lease_lost');
      const elapsed = Date.now() - disconnectedAt;
      if (
        before &&
        next &&
        before.observedAt <= disconnectedAt &&
        next.sha !== before.sha &&
        next.timestamp > before.timestamp &&
        elapsed >= 0 &&
        elapsed <= deploymentWindowMs &&
        next.uptime * 1000 <= elapsed + pulseMs + 5000
      ) {
        verifiedDeployment = next;
        state.deploymentRecoveries = (state.deploymentRecoveries ?? 0) + 1;
        if (state.deploymentRecoveries > maxDeploymentRecoveries) return mark('needs_review');
        mark('waiting');
        continue;
      }
    }
    if (status === 'complete') {
      state.lastThread = state.threadId;
      delete state.threadId;
    }
    state.restarts = (state.restarts ?? 0) + 1;
    if (state.restarts > 4) return mark('needs_review');
    mark('waiting');
    await sleep(waitMs, null, { signal }).catch(() => {});
  }
}
