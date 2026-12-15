/**
 * ops-collector.js — 运行舱采集器（指挥舱 G1 S1 刀1，task 6fcb5356）
 * 拉取模型：scheduler job 复用 host-exec ssh 逃逸，无宿主 daemon/写端点。
 * 契约（PrepPRD D1-D3）：0条=可疑须 source_status 佐证；失败 reason_code+last_error 双写；
 * 宁 stale 不假数据；next_run 绝对 UTC 或 NULL；
 * launchd 只认已加载；meta 白名单禁凭据。
 */
import { existsSync } from 'fs';
import { defaultExecAsync, buildHostCmd } from './host-exec.js';
import { statusFromCollectorState } from './ops-alarm-ledger.js';

import { OWN_LABEL_RE, parseLaunchctlList, parsePlistDump, computeNextRunUTC, extractOpenclawAgents, extractOpenclawSkills, inferAgentOrg, inferAgentRoleType, parseGhaCron, parseOpenclawCrons, PLIST_DUMP_CMD, parseCrontab, CRONTAB_CMD_MMV, CRONTAB_CMD_USVPS, CRONTAB_HOST_EXPECT, parseCrontabWithHost, GHA_CRON_CMD } from './ops-collector-hosts.js';
export { OWN_LABEL_RE, parseLaunchctlList, parsePlistDump, computeNextRunUTC, extractOpenclawAgents, extractOpenclawSkills, inferAgentOrg, inferAgentRoleType, parseGhaCron, parseOpenclawCrons, PLIST_DUMP_CMD, parseCrontab, CRONTAB_CMD_MMV, CRONTAB_CMD_USVPS, CRONTAB_HOST_EXPECT, parseCrontabWithHost, GHA_CRON_CMD };
import { DISCO_STAGES, DISCO_MIN_RUNS, DISCO_CONVERGED_RATE, parseEvalScore, inferDiscoStage, rollupAgentMaturity, rollupWorkflowMaturity, detectPostcondition, buildStageFlow, buildWorkflowMermaid, buildWorkflowPageBlocks } from './ops-collector-n8n.js';
export { DISCO_STAGES, DISCO_MIN_RUNS, DISCO_CONVERGED_RATE, parseEvalScore, inferDiscoStage, rollupAgentMaturity, rollupWorkflowMaturity, detectPostcondition, buildStageFlow, buildWorkflowMermaid, buildWorkflowPageBlocks };

export const INTERVAL_MS = parseInt(process.env.OPS_COLLECTOR_INTERVAL_MS || String(5 * 60 * 1000), 10);

let lastRunAt = 0;
let running = false;
export function __resetOpsCollectorForTest() { lastRunAt = 0; }

export async function writeHeartbeat(pool, source, host, status, reasonCode, lastError, collectedAt) {
  await pool.query(
    `INSERT INTO ops_source_heartbeats (source, host_alias, last_report_at, last_collected_at, source_status, reason_code, last_error, updated_at)
     VALUES ($1,$2,NOW(),$3,$4,$5,$6,NOW())
     ON CONFLICT (source, host_alias) DO UPDATE SET
       last_report_at=NOW(), source_status=$4, reason_code=$5, last_error=$6, updated_at=NOW(),
       last_collected_at=COALESCE($3, ops_source_heartbeats.last_collected_at)`,
    [source, host, collectedAt || null, status, reasonCode, lastError ? String(lastError).slice(0, 500) : null]
  );
}

async function writeAgentsSnapshot(pool, source, host, agents, collectedAt) {
  for (const a of agents) {
    await pool.query(
      `INSERT INTO ops_agents (source, host_alias, name, agent_type, status, last_seen_at, meta, updated_at)
       VALUES ($1,$2,$3,$4,'active',$5,$6,NOW())
       ON CONFLICT (source, host_alias, name) DO UPDATE SET
         agent_type=EXCLUDED.agent_type, status='active', last_seen_at=EXCLUDED.last_seen_at,
         meta=EXCLUDED.meta, updated_at=NOW()`,
      [source, host, a.name, a.agent_type || null, collectedAt, JSON.stringify(a.meta || {})]
    );
  }
  // 快照缺席 → offline（不删行，保 notion_id 与历史）
  await pool.query(
    `UPDATE ops_agents SET status='offline', updated_at=NOW()
     WHERE source=$1 AND host_alias=$2 AND status='active' AND last_seen_at < $3`,
    [source, host, collectedAt]
  );
}

async function writeSchedulesSnapshot(pool, source, host, entries, collectedAt) {
  for (const s of entries) {
    await pool.query(
      // updated_at 显式写 collectedAt（应用时钟），与下方 deactivation 阈值同源——
      // 若用 NOW()（DB 时钟）而 DB 时钟落后于应用时钟，本轮刚写的行会 updated_at < collectedAt 被误标 active=FALSE 闪断。
      // 闹钟总账（517，任务 fe10d1a0）：机器列随快照一起写；SET 里只有机器列——
      // owner_manual/note_manual/tree_bucket_manual 与挂树列（journey_id/workflow_id/ledger_status/registered_via）
      // 是人或导入脚本的结论，机器每 5 分钟覆盖会冲掉。前 9 个参数位置不动（测试按下标断言），新列只追加在后。
      `INSERT INTO ops_schedule_entries (source, host_alias, label, kind, schedule_desc, next_run_utc, last_state, last_exit_code, active, updated_at,
          interval_sec, enabled, last_run_at, last_success_at, last_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (source, host_alias, label) DO UPDATE SET
         kind=EXCLUDED.kind, schedule_desc=EXCLUDED.schedule_desc, next_run_utc=EXCLUDED.next_run_utc,
         last_state=EXCLUDED.last_state, last_exit_code=EXCLUDED.last_exit_code, active=TRUE, updated_at=$9,
         interval_sec=EXCLUDED.interval_sec, enabled=EXCLUDED.enabled,
         last_run_at=COALESCE(EXCLUDED.last_run_at, ops_schedule_entries.last_run_at),
         last_success_at=COALESCE(EXCLUDED.last_success_at, ops_schedule_entries.last_success_at),
         last_status=EXCLUDED.last_status`,
      [source, host, s.label, s.kind, s.schedule_desc || '', s.next_run_utc || null, s.last_state || null, s.last_exit_code ?? null, collectedAt,
        s.interval_sec ?? null, s.last_state !== 'disabled', s.last_run_at ?? null, s.last_success_at ?? null,
        statusFromCollectorState(s.last_state, s.last_exit_code)]
    );
  }
  if (entries.length) {
    await pool.query(
      `UPDATE ops_schedule_entries SET active=FALSE, updated_at=$3
       WHERE source=$1 AND host_alias=$2 AND active=TRUE AND updated_at < $3`,
      [source, host, collectedAt]
    );
  }
}

export function classifyError(e) {
  const msg = String(e?.message || '');
  const asyncDeadline = e?.code === null && e?.killed === true && e?.signal === 'SIGTERM'
    && ['code', 'killed', 'signal'].every(key => Object.hasOwn(e, key));
  if (asyncDeadline || /timed? ?out|connect|unreachable|Connection refused|ETIMEDOUT/i.test(msg)) return ['unreachable', 'ssh_or_exec_failed'];
  if (/schema_drift/.test(msg)) return ['schema_drift', 'schema_drift'];
  if (/No such file|not found|config_missing/i.test(msg)) return ['config_missing', 'config_missing'];
  return ['parse_error', 'parse_error'];
}

/** scheduler-jobs handler（needsPool:true）。opts 仅供测试注入。 */
export async function runOpsCollector(pool, opts = {}) {
  const now = opts.now ?? Date.now();
  if (running || now - lastRunAt < INTERVAL_MS) return { skipped: true };
  running = true;
  try {
    lastRunAt = now;
    const exec = opts.exec || defaultExecAsync;
    const inContainer = opts.inContainer ?? existsSync('/.dockerenv');
    const run = (cmd) => exec(buildHostCmd(cmd, inContainer, opts.keyExistsFn));
    const collectedAt = new Date(now).toISOString();
    const results = {};
    // 延后上报心跳写入异常，避免某一来源失联时连带中止其他现役采集。
    let heartbeatError;
    const reportFailure = async (source, host, error) => {
      const [status, code] = classifyError(error);
      try {
        await writeHeartbeat(pool, source, host, status, code, error.message);
      } catch (writeError) {
        heartbeatError ??= writeError;
      }
    };

    // —— 腿1: launchd@local ——（只认已加载；0行=可疑判失败）
    try {
      const list = parseLaunchctlList(await run('launchctl list'));
      if (list.length === 0) throw new Error('parse_error: launchctl list 解析出 0 行自家任务（0=可疑，禁当真空）');
      let hostTz = 'America/Los_Angeles';
      try { hostTz = String(await run('readlink /etc/localtime')).split('zoneinfo/')[1]?.trim() || hostTz; } catch { /* 展示级信息，失败用默认 */ }
      const { plists } = parsePlistDump(await run(PLIST_DUMP_CMD));
      const agents = list.map((l) => ({
        name: l.label, agent_type: 'launchd_job',
        meta: { pid: l.pid, last_exit_code: l.lastExitCode },
      }));
      const schedules = [];
      for (const l of list) {
        const p = plists.get(l.label);
        if (!p) continue;
        const lastState = l.pid ? 'running' : (l.lastExitCode === 0 ? 'ok' : `exit ${l.lastExitCode}`);
        if (p.StartCalendarInterval) {
          schedules.push({
            label: l.label, kind: 'launchd_calendar',
            schedule_desc: `calendar(${hostTz}): ${JSON.stringify(p.StartCalendarInterval)}`,
            next_run_utc: computeNextRunUTC(p.StartCalendarInterval, new Date(now), hostTz),
            last_state: lastState, last_exit_code: l.lastExitCode,
          });
        } else if (p.StartInterval) {
          schedules.push({
            label: l.label, kind: 'launchd_interval',
            schedule_desc: `约每 ${p.StartInterval} 秒`, // 锚点=加载时刻，禁假精确
            next_run_utc: null, last_state: lastState, last_exit_code: l.lastExitCode,
            interval_sec: Number(p.StartInterval) > 0 ? Number(p.StartInterval) : null,
          });
        }
      }
      await writeAgentsSnapshot(pool, 'launchd', 'local', agents, collectedAt);
      await writeSchedulesSnapshot(pool, 'launchd', 'local', schedules, collectedAt);
      await writeHeartbeat(pool, 'launchd', 'local', 'ok', null, null, collectedAt);
      results.launchd = { ok: true, agents: agents.length, schedules: schedules.length };
    } catch (e) {
      await reportFailure('launchd', 'local', e);
      results.launchd = { ok: false };
    }

    // —— 腿2: gha@github（静态解析宿主 checkout，失败不阻塞）——
    try {
      const entries = parseGhaCron(await run(GHA_CRON_CMD));
      await writeSchedulesSnapshot(pool, 'gha', 'github', entries, collectedAt);
      await writeHeartbeat(pool, 'gha', 'github', 'ok', null, null, collectedAt);
      results.gha = { ok: true, schedules: entries.length };
    } catch (e) {
      await reportFailure('gha', 'github', e);
      results.gha = { ok: false };
    }

    // —— 腿3a: crontab@mmv ——（buildHostCmd 的逃逸目标就是 MMV，见 CRONTAB_CMD_MMV 注释）
    try {
      const entries = parseCrontabWithHost(await run(CRONTAB_CMD_MMV), CRONTAB_HOST_EXPECT.mmv);
      await writeSchedulesSnapshot(pool, 'crontab', 'mmv', entries, collectedAt);
      await writeHeartbeat(pool, 'crontab', 'mmv', 'ok', null, null, collectedAt);
      results.crontab_mmv = { ok: true, schedules: entries.length };
    } catch (e) {
      await reportFailure('crontab', 'mmv', e);
      results.crontab_mmv = { ok: false };
    }

    // —— 腿3b: crontab@us-vps ——（显式 ssh 回本机宿主；host-exec 的默认逃逸到不了这里）
    // 这才是本次要补的缺口：22 条活（Notion 派单轮询、opc-* 五个同步、守卫、备份）零留痕。
    // 两腿都用 parseCrontabWithHost 自证落点：采到别的机器立刻抛错，不入错机器的数据。
    try {
      // 这里**故意不用 run()**：run 会再包一层 buildHostCmd，把命令套进
      // ssh→MMV，于是变成 ssh→MMV→ssh 172.17.0.1，而 MMV 的 docker 网关不是
      // us-vps（0921 实证：心跳 unreachable）。本腿自己就是完整的 ssh 命令，
      // 容器直接能到 172.17.0.1，不需要也不能再逃一次。
      const entries = parseCrontabWithHost(await exec(CRONTAB_CMD_USVPS), CRONTAB_HOST_EXPECT['us-vps']);
      await writeSchedulesSnapshot(pool, 'crontab', 'us-vps', entries, collectedAt);
      await writeHeartbeat(pool, 'crontab', 'us-vps', 'ok', null, null, collectedAt);
      results.crontab_usvps = { ok: true, schedules: entries.length };
    } catch (e) {
      await reportFailure('crontab', 'us-vps', e);
      results.crontab_usvps = { ok: false };
    }

    if (heartbeatError) throw heartbeatError;
    return { ok: true, results };
  } finally {
    running = false;
  }
}
