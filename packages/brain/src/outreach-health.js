import { existsSync } from 'fs';
import { defaultExecAsync, buildHostCmd } from './host-exec.js';

export function parseOutreachHealth(logTail) {
  const lines = String(logTail || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { verdict: 'unknown', stalledTicks: 0, reason: null };
  let stalled = 0;
  let reason = null;
  for (const l of lines) {
    if (/单#\d+:/.test(l) || /已发送|发送成功/.test(l)) {
      return { verdict: 'healthy', stalledTicks: 0, reason: null };
    }
    const m = l.match(/话术缺失: (\S+)|发送失败|锁获取失败|异常/);
    if (m) { stalled += 1; reason = reason || (m[1] ? `NO_SCRIPT(${m[1].replace('NO_SCRIPT ', '')})` : m[0]); }
  }
  if (stalled >= 3) return { verdict: 'stalled', stalledTicks: stalled, reason };
  if (stalled > 0) return { verdict: 'degraded', stalledTicks: stalled, reason };
  return { verdict: 'idle', stalledTicks: 0, reason: null };
}

let lastRunAt = 0;
const INTERVAL_MS = 5 * 60 * 1000;

async function runRemoteOutreach(opts) {
  const out = { local: { status: 'retired', reason: 'gateway_moved_to_macstudio' } };
  try {
    const command = "ssh -o BatchMode=yes -o ConnectTimeout=20 mmv "
      + "\"ssh -o BatchMode=yes -o ConnectTimeout=8 jinnuoshengyuan@100.86.57.69 'tail -12 ~/outreach.log'\"";
    const tail = await (opts.remoteExecFn ?? defaultExecAsync)(
      buildHostCmd(command, opts.inContainer ?? existsSync('/.dockerenv')), { timeoutMs: 30_000 });
    out.outreach = parseOutreachHealth(tail);
  } catch {
    out.outreach = { verdict: 'unknown', error: 'outreach_evidence_unavailable' };
  }
  if (out.outreach.verdict === 'stalled' && opts.raiseFn) {
    await opts.raiseFn('P1', 'outreach_stalled',
      `触达线空转 ${out.outreach.stalledTicks} 轮：${out.outreach.reason}。检查飞书话术表「启用状态」。`,
      { debounce: { n: 1, cooldownMs: 180 * 60 * 1000 } });
  }
  return out;
}

export async function runOutreachHealth(_pool, opts = {}) {
  const now = opts.nowMs ?? Date.now();
  if (now - lastRunAt < INTERVAL_MS) return { skipped: true };
  lastRunAt = now;
  return runRemoteOutreach(opts);
}
