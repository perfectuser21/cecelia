/**
 * 统一领单租约 + 设备锁跟租约走（派发总闸 G，任务 c5f6e683）——真 PG。
 *
 * 钉住：claim 带租约落 task_leases；heartbeat 续约并把设备锁 expires_at 拉到租约；
 * reaper 按任务类型现有语义回队 / 判 lost 并放设备锁；Brain 租约（openclaw-agent）过期先探活；
 * 设备锁不再被持有者 in_progress 无限压住；设备池表及历史迁移保留。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { taskLeaseFixture, seedTask } from '../helpers/task-lease-pg-fixture.js';
import { randomUUID } from 'node:crypto';
import { finalizeTask } from '../../lib/task-terminal.js';
import { acquireDeviceLock } from '../../device-lock-helpers.js';
import {
  claimTaskWithLease, heartbeatTaskLease, releaseTaskLease, setBrainLease, reapExpiredLeases,
} from '../../lib/task-lease.js';

const PHONE = 'ANGYVB4311010223';
let fx;
let pool;

beforeEach(async () => { fx = await taskLeaseFixture(); pool = fx.pool; });
afterEach(async () => { if (fx) await fx.close(); fx = null; });

const expireLease = (taskId, ago = '1 minute') => pool.query(
  `UPDATE task_leases SET lease_until = NOW() - $2::interval WHERE task_id = $1`, [taskId, ago],
);
const taskRow = async (id) => (await pool.query('SELECT * FROM tasks WHERE id = $1', [id])).rows[0];
const leaseRow = async (id) => (await pool.query('SELECT * FROM task_leases WHERE task_id = $1', [id])).rows[0];
const lockRow = async (serial) => (await pool.query('SELECT * FROM device_locks WHERE device_name = $1', [serial])).rows[0];
const noProbe = async () => { throw new Error('probe must not be called'); };

describe('统一领单 claim + lease', { concurrent: false }, () => {
  it('显式 start 原子启动、落租约并可返回完整 heartbeat 合同', async () => {
    const id = await seedTask(pool);
    const r = await claimTaskWithLease(pool, { taskId: id, claimer: 'native-phone', leaseSeconds: 120, start: true });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('in_progress');
    const t = await taskRow(id);
    expect(t.status).toBe('in_progress');
    expect(t.started_at).toBeTruthy();
    expect(t.status_history).toEqual([expect.objectContaining({ from: 'queued', to: 'in_progress', source: 'claim' })]);
    expect((await leaseRow(id)).lease_seconds).toBe(120);
    const hb = await heartbeatTaskLease(pool, { taskId: id, claimer: 'native-phone', leaseSeconds: 180 });
    expect(hb).toMatchObject({ ok: true, lease: { lease_seconds: 180, heartbeat_count: 1 } });
    expect(new Date(hb.lease.lease_until).getTime()).toBeGreaterThan(Date.now());
    expect((await claimTaskWithLease(pool, { taskId: id, claimer: 'native-phone', leaseSeconds: 120, start: true })).status).toBe(409);
    expect((await taskRow(id)).status_history).toHaveLength(1);
  });

  it('缺省或 false 不启动，缺少有效租约或非布尔 start 不认领', async () => {
    for (const start of [undefined, false]) {
      const id = await seedTask(pool);
      expect((await claimTaskWithLease(pool, { taskId: id, claimer: 'legacy', leaseSeconds: 120, start })).status).toBe(200);
      expect((await taskRow(id)).status).toBe('queued');
    }
    for (const options of [{ start: true }, { start: true, leaseSeconds: 'invalid' }, { start: 'true', leaseSeconds: 120 }]) {
      const id = await seedTask(pool);
      expect((await claimTaskWithLease(pool, { taskId: id, claimer: 'native-phone', ...options })).status).toBe(400);
      expect((await taskRow(id)).claimed_by).toBeNull();
      expect(await leaseRow(id)).toBeUndefined();
    }
  });

  it('start 拒绝 blocked 与终态，并发仅一个 owner 成功', async () => {
    for (const status of ['blocked', 'completed', 'failed', 'cancelled']) {
      const id = await seedTask(pool, { status });
      expect((await claimTaskWithLease(pool, { taskId: id, claimer: 'native-phone', leaseSeconds: 120, start: true })).status).toBe(409);
      expect((await taskRow(id)).status).toBe(status);
      expect((await taskRow(id)).claimed_by).toBeNull();
      expect(await leaseRow(id)).toBeUndefined();
    }
    const id = await seedTask(pool);
    const results = await Promise.all(['one', 'two'].map(claimer => claimTaskWithLease(pool, { taskId: id, claimer, leaseSeconds: 120, start: true })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await taskRow(id)).claimed_by).toBe((await leaseRow(id)).claimer);
  });

  it('lease 落盘失败回滚 claim、status、started_at 与 history', async () => {
    const id = await seedTask(pool);
    await pool.query(`CREATE FUNCTION reject_lease() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'lease storage failed'; END $$;
      CREATE TRIGGER reject_lease BEFORE INSERT ON task_leases FOR EACH ROW EXECUTE FUNCTION reject_lease();`);
    await expect(claimTaskWithLease(pool, { taskId: id, claimer: 'native-phone', leaseSeconds: 120, start: true })).rejects.toThrow('lease storage failed');
    const t = await taskRow(id);
    expect(t.status).toBe('queued');
    expect(t.claimed_by).toBeNull();
    expect(t.started_at).toBeNull();
    expect(t.status_history).toEqual([]);
    expect(await leaseRow(id)).toBeUndefined();
  });

  it('claim 带 lease_seconds：认领成功并落租约行，返回 lease_until', async () => {
    const id = await seedTask(pool);
    const r = await claimTaskWithLease(pool, { taskId: id, claimer: 'factory-dispatcher@mmv', executorKind: 'openclaw-agent', leaseSeconds: 120 });
    expect(r.status).toBe(200);
    expect(r.body.claimed_by).toBe('factory-dispatcher@mmv');
    expect(r.body.lease_until).toBeTruthy();
    const l = await leaseRow(id);
    expect(l.claimer).toBe('factory-dispatcher@mmv');
    expect(l.source).toBe('claim');
    expect(l.lease_seconds).toBe(120);
  });

  it('不带 lease_seconds：行为与旧 claim 一致，不落租约', async () => {
    const id = await seedTask(pool);
    const r = await claimTaskWithLease(pool, { taskId: id, claimer: 'x' });
    expect(r.status).toBe(200);
    expect(r.body.executor_kind).toBe('headed-session');
    expect(await leaseRow(id)).toBeUndefined();
  });

  it('已被别人认领 → 409，不落租约；不存在 → 404', async () => {
    const id = await seedTask(pool, { claimed_by: 'someone' });
    const r = await claimTaskWithLease(pool, { taskId: id, claimer: 'me', leaseSeconds: 60 });
    expect(r.status).toBe(409);
    expect(r.body.claimed_by).toBe('someone');
    expect(await leaseRow(id)).toBeUndefined();
    const missing = await claimTaskWithLease(pool, { taskId: '00000000-0000-4000-8000-000000000000', claimer: 'me', leaseSeconds: 60 });
    expect(missing.status).toBe(404);
  });

  it('非法 on_lease_expire → 400', async () => {
    const id = await seedTask(pool);
    const r = await claimTaskWithLease(pool, { taskId: id, claimer: 'me', leaseSeconds: 60, onExpire: 'explode' });
    expect(r.status).toBe(400);
    expect((await taskRow(id)).claimed_by).toBeNull();
  });

  it('heartbeat：同领单方续约并把它持有的设备锁 expires_at 拉到租约；别的领单方 → lease_lost', async () => {
    const id = await seedTask(pool, { status: 'in_progress' });
    await claimTaskWithLease(pool, { taskId: id, claimer: 'runner-a', leaseSeconds: 60 });
    expect((await acquireDeviceLock(id, PHONE, 1, pool)).result).toBe('acquired');
    const hb = await heartbeatTaskLease(pool, { taskId: id, claimer: 'runner-a', leaseSeconds: 900 });
    expect(hb.ok).toBe(true);
    const l = await leaseRow(id);
    expect(l.heartbeat_count).toBe(1);
    expect(new Date(l.lease_until).getTime()).toBeGreaterThan(Date.now() + 800_000);
    expect(new Date((await lockRow(PHONE)).expires_at).getTime()).toBe(new Date(l.lease_until).getTime());
    const foreign = await heartbeatTaskLease(pool, { taskId: id, claimer: 'runner-b', leaseSeconds: 60 });
    expect(foreign).toMatchObject({ ok: false, reason: 'lease_lost' });
  });

  it('heartbeat：任务已终态或租约已被回收 → lease_lost（执行者据此停手）', async () => {
    const id = await seedTask(pool);
    await claimTaskWithLease(pool, { taskId: id, claimer: 'r', leaseSeconds: 60 });
    await pool.query(`UPDATE tasks SET status = 'failed' WHERE id = $1`, [id]);
    expect((await heartbeatTaskLease(pool, { taskId: id, claimer: 'r' })).ok).toBe(false);
    const id2 = await seedTask(pool);
    await claimTaskWithLease(pool, { taskId: id2, claimer: 'r', leaseSeconds: 60 });
    await releaseTaskLease(pool, { taskId: id2, claimer: 'r', reason: 'done' });
    expect((await heartbeatTaskLease(pool, { taskId: id2, claimer: 'r' })).ok).toBe(false);
  });
});

describe('task-lease-reaper：过期租约按任务类型语义回收', { concurrent: false }, () => {
  it('bridge 类（合同 onStale=requeue）：回队、清认领、租约 requeue_count+1、放设备锁', async () => {
    const id = await seedTask(pool, { status: 'in_progress', executor_kind: 'bridge' });
    await claimTaskWithLease(pool, { taskId: id, claimer: 'w', executorKind: 'bridge', leaseSeconds: 60 });
    await pool.query(`UPDATE tasks SET status = 'in_progress' WHERE id = $1`, [id]);
    expect((await acquireDeviceLock(id, PHONE, 30, pool)).result).toBe('acquired');
    await expireLease(id);
    const out = await reapExpiredLeases(pool, { probe: noProbe });
    expect(out.requeued).toBe(1);
    const t = await taskRow(id);
    expect(t.status).toBe('queued');
    expect(t.claimed_by).toBeNull();
    expect((await lockRow(PHONE)).locked_by).toBeNull();
    const l = await leaseRow(id);
    expect(l.released_at).not.toBeNull();
    expect(l.release_reason).toBe('expired_requeued');
    expect(l.requeue_count).toBe(1);
    const ev = await pool.query(`SELECT event_type FROM task_events WHERE task_id = $1`, [id]);
    expect(ev.rows.map((r) => r.event_type)).toContain('lease_expired');
  });

  it('openclaw-agent 类（外部执行者，onStale=fail）claim 租约过期：判 lost=failed，写 lease_expired 原因并放锁', async () => {
    const id = await seedTask(pool, { status: 'queued', task_type: 'skill_factory_run' });
    await claimTaskWithLease(pool, { taskId: id, claimer: 'factory-dispatcher@mmv', executorKind: 'openclaw-agent', leaseSeconds: 60 });
    await pool.query(`UPDATE tasks SET status = 'in_progress' WHERE id = $1`, [id]);
    expect((await acquireDeviceLock(id, PHONE, 30, pool)).result).toBe('acquired');
    await expireLease(id);
    const out = await reapExpiredLeases(pool, { probe: noProbe });
    expect(out.failed).toBe(1);
    const t = await taskRow(id);
    expect(t.status).toBe('failed');
    expect(t.error_message).toMatch(/^lease_expired/);
    expect(t.result.lease_expired.claimer).toBe('factory-dispatcher@mmv');
    expect((await lockRow(PHONE)).locked_by).toBeNull();
  });

  it('领单方显式 on_lease_expire=requeue 覆盖类型默认', async () => {
    const id = await seedTask(pool);
    await claimTaskWithLease(pool, { taskId: id, claimer: 'c', executorKind: 'openclaw-agent', leaseSeconds: 60, onExpire: 'requeue' });
    await expireLease(id);
    expect((await reapExpiredLeases(pool, { probe: noProbe })).requeued).toBe(1);
    expect((await taskRow(id)).status).toBe('queued');
  });

  it('回队次数到上限 → failed（不无限回队）', async () => {
    const id = await seedTask(pool);
    await claimTaskWithLease(pool, { taskId: id, claimer: 'c', executorKind: 'bridge', leaseSeconds: 60 });
    await pool.query('UPDATE task_leases SET requeue_count = 2 WHERE task_id = $1', [id]);
    await expireLease(id);
    const out = await reapExpiredLeases(pool, { probe: noProbe });
    expect(out.failed).toBe(1);
    expect((await taskRow(id)).error_message).toMatch(/lease_expired.*retries_exhausted/);
  });

  it('queued + 认领挂着的 headed-session 领单（us-price 形态）：过期即释放认领回队', async () => {
    const id = await seedTask(pool, { task_type: 'qiumi_task' });
    await claimTaskWithLease(pool, { taskId: id, claimer: 'us-price-keyword:abc', leaseSeconds: 60 });
    await expireLease(id);
    expect((await reapExpiredLeases(pool, { probe: noProbe })).requeued).toBe(1);
    const t = await taskRow(id);
    expect(t.status).toBe('queued');
    expect(t.claimed_by).toBeNull();
  });

  it('任务已终态 / 认领已换人：只关租约，不动任务', async () => {
    const a = await seedTask(pool);
    await claimTaskWithLease(pool, { taskId: a, claimer: 'c', leaseSeconds: 60 });
    await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [a]);
    const b = await seedTask(pool);
    await claimTaskWithLease(pool, { taskId: b, claimer: 'c', leaseSeconds: 60 });
    await pool.query(`UPDATE tasks SET claimed_by = 'other' WHERE id = $1`, [b]);
    await expireLease(a);
    await expireLease(b);
    const out = await reapExpiredLeases(pool, { probe: noProbe });
    expect(out.released).toBe(2);
    expect((await taskRow(a)).status).toBe('completed');
    expect((await taskRow(b)).claimed_by).toBe('other');
    expect((await leaseRow(a)).release_reason).toBe('task_terminal');
    expect((await leaseRow(b)).release_reason).toBe('claim_changed');
  });

  it('未过期租约不动', async () => {
    const id = await seedTask(pool);
    await claimTaskWithLease(pool, { taskId: id, claimer: 'c', executorKind: 'bridge', leaseSeconds: 600 });
    const out = await reapExpiredLeases(pool, { probe: noProbe });
    expect(out).toMatchObject({ requeued: 0, failed: 0, released: 0 });
    expect((await taskRow(id)).claimed_by).toBe('c');
  });

  it('Brain 租约（openclaw-agent 自派）过期：探活 alive → 续 15 分钟；unknown → 判 lost；dead 且刚过期 → 留给专属收割', async () => {
    const alive = await seedTask(pool, { status: 'in_progress', executor_kind: 'openclaw-agent', claimed_by: 'dispatcher', payload: { run_id: 'r-alive' } });
    const lost = await seedTask(pool, { status: 'in_progress', executor_kind: 'openclaw-agent', claimed_by: 'dispatcher', payload: { run_id: 'r-lost' } });
    const dead = await seedTask(pool, { status: 'in_progress', executor_kind: 'openclaw-agent', claimed_by: 'dispatcher', payload: { run_id: 'r-dead' } });
    for (const id of [alive, lost, dead]) await setBrainLease(pool, id, 1800);
    expect((await leaseRow(alive)).claimer).toBeNull();
    await expireLease(alive);
    await expireLease(lost);
    await expireLease(dead, '2 minutes');
    const verdicts = { 'r-alive': 'alive', 'r-lost': 'unknown', 'r-dead': 'dead' };
    const out = await reapExpiredLeases(pool, { probe: async (t) => verdicts[t.payload.run_id] });
    expect(out).toMatchObject({ extended: 1, failed: 1, skipped: 1 });
    const la = await leaseRow(alive);
    expect(la.extend_count).toBe(1);
    expect(new Date(la.lease_until).getTime()).toBeGreaterThan(Date.now() + 800_000);
    expect((await taskRow(alive)).status).toBe('in_progress');
    expect((await taskRow(lost)).status).toBe('failed');
    expect((await taskRow(lost)).error_message).toMatch(/lease_expired.*probe=unknown/);
    expect((await taskRow(dead)).status).toBe('in_progress');
  });

  it('Brain 租约 dead 且过期超过宽限（专属收割没收走）→ 判 lost', async () => {
    const id = await seedTask(pool, { status: 'in_progress', executor_kind: 'openclaw-agent', payload: { run_id: 'r1' } });
    await setBrainLease(pool, id, 1800);
    await expireLease(id, '15 minutes');
    const out = await reapExpiredLeases(pool, { probe: async () => 'dead' });
    expect(out.failed).toBe(1);
  });

  it('setBrainLease 同步把任务持有的设备锁 expires_at 拉到租约', async () => {
    const id = await seedTask(pool, { status: 'in_progress', executor_kind: 'openclaw-agent' });
    expect((await acquireDeviceLock(id, PHONE, 1, pool)).result).toBe('acquired');
    await setBrainLease(pool, id, 3600);
    const l = await leaseRow(id);
    expect(new Date((await lockRow(PHONE)).expires_at).getTime()).toBe(new Date(l.lease_until).getTime());
  });
});

describe('设备锁跟租约走（不再被 in_progress 无限压住）', { concurrent: false }, () => {
  async function holdExpired(holder, lockedAgo = '1 minute') {
    await pool.query(
      `UPDATE device_locks SET locked_by = $1, locked_at = NOW() - $3::interval, expires_at = NOW() - INTERVAL '30 seconds' WHERE device_name = $2`,
      [String(holder), PHONE, lockedAgo],
    );
  }

  it('持有者 in_progress 且租约有效 → 锁 TTL 过期也不可抢', async () => {
    const holder = await seedTask(pool, { status: 'in_progress' });
    await claimTaskWithLease(pool, { taskId: holder, claimer: 'h', leaseSeconds: 600 });
    await holdExpired(holder);
    expect((await acquireDeviceLock(await seedTask(pool), PHONE, 30, pool)).result).toBe('locked');
  });

  it('持有者 in_progress 但租约已过期 → 可抢（只回收已过期的）', async () => {
    const holder = await seedTask(pool, { status: 'in_progress' });
    await claimTaskWithLease(pool, { taskId: holder, claimer: 'h', leaseSeconds: 600 });
    await expireLease(holder);
    await holdExpired(holder);
    const rival = await seedTask(pool);
    const r = await acquireDeviceLock(rival, PHONE, 30, pool);
    expect(r.result).toBe('acquired');
    expect(r.lock.locked_by).toBe(rival);
  });

  it('无租约的旧持有者 in_progress：4 小时内仍保护，超过 4 小时（TTL 上限）锁随之过期', async () => {
    const holder = await seedTask(pool, { status: 'in_progress' });
    await holdExpired(holder, '1 hour');
    expect((await acquireDeviceLock(await seedTask(pool), PHONE, 30, pool)).result).toBe('locked');
    await holdExpired(holder, '5 hours');
    expect((await acquireDeviceLock(await seedTask(pool), PHONE, 30, pool)).result).toBe('acquired');
  });

  it('锁未过期：无论租约如何都不可抢（never take over another run）', async () => {
    const holder = await seedTask(pool, { status: 'in_progress' });
    await claimTaskWithLease(pool, { taskId: holder, claimer: 'h', leaseSeconds: 600 });
    await expireLease(holder);
    expect((await acquireDeviceLock(holder, PHONE, 30, pool)).result).toBe('acquired');
    expect((await acquireDeviceLock(await seedTask(pool), PHONE, 30, pool)).result).toBe('locked');
  });
});

describe('租约 fixture 与现役统一终态 SQL 一致', { concurrent: false }, () => {
  it('059 迁移在私有 schema 建真实 task_runs，任务外键级联清理', async () => {
    const relation = await pool.query(`SELECT table_schema FROM information_schema.tables
      WHERE table_name = 'task_runs' AND table_schema = current_schema()`);
    expect(relation.rows).toEqual([{ table_schema: fx.schema }]);
    expect((await pool.query("SELECT version FROM schema_version WHERE version = '059'")).rows).toEqual([{ version: '059' }]);
    const id = await seedTask(pool);
    const runId = randomUUID();
    await pool.query('INSERT INTO task_runs (task_id, run_id) VALUES ($1, $2)', [id, runId]);
    expect((await pool.query('SELECT status, context, result, ended_at FROM task_runs WHERE run_id = $1', [runId])).rows)
      .toEqual([{ status: 'running', context: {}, result: {}, ended_at: null }]);
    await pool.query('DELETE FROM tasks WHERE id = $1', [id]);
    expect((await pool.query('SELECT id FROM task_runs WHERE run_id = $1', [runId])).rows).toEqual([]);
    await expect(pool.query('INSERT INTO task_runs (task_id, run_id) VALUES ($1, $2)', [id, randomUUID()]))
      .rejects.toMatchObject({ code: '23503' });
  });

  it.each(['completed', 'failed'])('legacy 任务依旧可通过统一入口落 %s', async status => {
    const id = await seedTask(pool, { status: 'in_progress', claimed_by: 'legacy-owner' });
    expect((await finalizeTask(pool, id, status, { relay: false })).rowCount).toBe(1);
    expect(await taskRow(id)).toMatchObject({ status, claimed_by: null });
  });

  it.each(['missing', 'foreign_task', 'foreign_run', 'running', 'not_ended', 'foreign_source', 'failed', 'success'])(
    'common-owned 完成必须具备同任务同运行的真实已结束成功证明：%s', async evidence => {
      const id = await seedTask(pool, { status: 'in_progress', claimed_by: 'common-runner' });
      const runId = randomUUID();
      const result = {
        workflow_common_runner: { task_id: id, run_id: runId },
        common_runner: { run_id: runId },
        common_runner_observation: { evidence: {
          central_readback: { recording_status: 'confirmed', status: 'success' },
          authenticated_receipt: { run_id: runId, execution_unknown: false },
        } },
      };
      await pool.query('UPDATE tasks SET result = $2::jsonb WHERE id = $1', [id, JSON.stringify(result)]);
      if (evidence !== 'missing') {
        await pool.query(`INSERT INTO task_runs (task_id, run_id, status, ended_at, context)
          VALUES ($1, $2, $3, $4, $5::jsonb)`, [
          evidence === 'foreign_task' ? await seedTask(pool) : id,
          evidence === 'foreign_run' ? randomUUID() : runId,
          ['running', 'failed'].includes(evidence) ? evidence : 'success',
          evidence === 'not_ended' ? null : new Date(),
          JSON.stringify({ source: evidence === 'foreign_source' ? 'other-runner' : 'workflow-common-runner' }),
        ]);
      }
      const before = await taskRow(id);
      const terminal = await finalizeTask(pool, id, 'completed', { relay: false });
      expect(terminal.rowCount).toBe(evidence === 'success' ? 1 : 0);
      if (evidence === 'success') {
        expect(await taskRow(id)).toMatchObject({ status: 'completed', claimed_by: null, result });
        expect((await taskRow(id)).completed_at).not.toBeNull();
      } else {
        expect(await taskRow(id)).toEqual(before);
      }
    },
  );
});

describe('P-Stack 监督者按原单领取代次独占续租', () => {
  async function headed() {
    const taskId = await seedTask(pool, {task_type:'dev', payload:{headed_manual:'true', work_kind:'coding_mutation'}});
    const claimer = 'interactive-dev-skill';
    const {body} = await claimTaskWithLease(pool, {taskId, claimer, start:true, leaseSeconds:3600});
    return {taskId, claimer, claimEpoch:body.claim_epoch};
  }

  it('并发竞争只有一方获准，同代重试幂等，旧版看护续租不取得监督权', async () => {
    const claim = await headed();
    const owners = [randomUUID(), randomUUID()];
    const results = await Promise.all(owners.map(pstackOwner => heartbeatTaskLease(pool, {...claim,pstackOwner})));
    expect(results.filter(r => r.ok)).toHaveLength(1);
    const owner = owners[results.findIndex(r => r.ok)];
    expect(results.find(r => r.ok).pstackOwner).toBe(owner);
    const alias = (await pool.query(`SELECT to_char(claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS epoch
      FROM task_leases WHERE task_id=$1`, [claim.taskId])).rows[0].epoch;
    expect((await heartbeatTaskLease(pool, {...claim, claimEpoch:alias, pstackOwner:randomUUID()})).ok).toBe(false);
    const retry = await heartbeatTaskLease(pool, {...claim, claimEpoch:alias, pstackOwner:owner});
    expect(retry).toMatchObject({ok:true, pstackOwner:owner, lease:{heartbeat_count:2}});
    expect((await heartbeatTaskLease(pool, claim)).pstackOwner).toBeUndefined();
    const events = await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='pstack_supervisor_bound'", [claim.taskId]);
    expect(events.rows).toHaveLength(1);
    expect(JSON.stringify(events.rows)).not.toContain(owner);
    await pool.query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1", [claim.taskId]);
    const epoch = (await pool.query("UPDATE task_leases SET claimed_at=claimed_at+interval '1 microsecond' WHERE task_id=$1 RETURNING claimed_at::text", [claim.taskId])).rows[0].claimed_at;
    expect((await heartbeatTaskLease(pool, {...claim, pstackOwner:owner})).ok).toBe(false);
    expect((await heartbeatTaskLease(pool, {...claim, claimEpoch:epoch, pstackOwner:randomUUID()})).ok).toBe(true);
  });

  it('非法身份、过期、改派的监督者不能延长租约', async () => {
    const claim = {...await headed(), pstackOwner:randomUUID()};
    for (const patch of [{claimEpoch:undefined},{pstackOwner:null},{pstackOwner:'invalid'},{claimer:'other'},{leaseSeconds:7200}]) {
      expect((await heartbeatTaskLease(pool, {...claim,...patch})).ok).toBe(false);
    }
    await pool.query("UPDATE tasks SET payload=payload||'{\"current_run_id\":\"managed\"}' WHERE id=$1", [claim.taskId]);
    expect((await heartbeatTaskLease(pool, claim)).ok).toBe(false);
    await pool.query("UPDATE tasks SET payload=payload-'current_run_id' WHERE id=$1", [claim.taskId]);
    await expireLease(claim.taskId);
    expect((await heartbeatTaskLease(pool, claim)).ok).toBe(false);
    expect((await leaseRow(claim.taskId)).heartbeat_count).toBe(0);
  });

  it('绑定留痕不可写时回滚续租', async () => {
    const claim = {...await headed(), pstackOwner:randomUUID()};
    await pool.query("ALTER TABLE task_events ADD CHECK(event_type <> 'pstack_supervisor_bound')");
    await expect(heartbeatTaskLease(pool, claim)).rejects.toMatchObject({code:'23514'});
    expect((await leaseRow(claim.taskId)).heartbeat_count).toBe(0);
  });
});
