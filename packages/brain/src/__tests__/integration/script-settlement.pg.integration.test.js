import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { taskLeaseFixture, seedTask } from '../helpers/task-lease-pg-fixture.js';
import { reapExpiredLeases, setBrainLease } from '../../lib/task-lease.js';
import { SCRIPT_LIMITS } from '../../lib/script-task-spec.js';
import { startRun } from '../../lib/task-run.js';
import { reapLegacyScriptRuns } from '../../script-executor.js';
import { settleScriptRun } from '../../script-settlement.js';
import { listComputeWorkerIds } from '../../machine-registry.js';

vi.mock('../../event-bus.js', () => ({ emit: vi.fn() }));

let fixture, pool, row, receipt, run;
const task = async () => (await pool.query('SELECT * FROM tasks')).rows[0];
const runs = async () => (await pool.query('SELECT * FROM task_runs')).rows;
const events = async () => (await pool.query("SELECT payload FROM task_events WHERE event_type='script_attempt_failed'")).rows;
const settle = (changes = {}) => settleScriptRun(pool, row, {
  exit: 1, timedOut: false, stdout: JSON.stringify(receipt), stderr: '', ...changes,
}, run);

beforeEach(async () => {
  fixture = await taskLeaseFixture();
  pool = fixture.pool;
  await pool.query(`ALTER TABLE tasks ADD COLUMN trigger_source text DEFAULT 'recurring', ADD COLUMN recurring_task_id uuid;
    ALTER TABLE task_runs ADD COLUMN workflow_id uuid;
    CREATE TABLE workflows(id uuid PRIMARY KEY)`);
  const id = randomUUID(), recurring = randomUUID();
  run = { runId: `script-${id}-a1`, hostId: listComputeWorkerIds()[0] };
  receipt = { task_id: id, activity: 'check', status: '业务阻断', exit: 1 };
  await seedTask(pool, { id, status: 'in_progress', task_type: 'script_run', executor_kind: 'script',
    payload: { host_id: run.hostId, script_run_id: run.runId, workflow_id: randomUUID(),
      commerce_skill: 'commerce-operations', commerce_activity: 'check', commerce_evidence_revision: 'a'.repeat(40),
      work_kind: 'operations', runtime_requires_llm: false, recurring_slot: new Date().toISOString(), recurring_task_id: recurring } });
  await pool.query('UPDATE tasks SET recurring_task_id=$1', [recurring]);
  row = await task();
  await startRun({ taskId: id, runId: run.runId, source: 'script' }, { pool });
});
afterEach(async () => { await fixture?.close(); });

it.each(['Python', 'JSON.stringify', 'Python 含角色原因', 'Python 单角色'])('%s 定时只读巡检首轮确定阻断即失败，重复回调不改回执、不重排', async format => {
  if (format === 'Python 含角色原因') {
    receipt.blockers = { market: ['角色仍在等待'], production: ['角色状态阻断或未知'],
      operations: ['来源时间超出最近3小时'], review: ['缺角色回执'] };
  }
  if (format === 'Python 单角色') receipt.blockers = { review: ['商品归属或审核待核'] };
  const stdout = format !== 'JSON.stringify'
    ? execFileSync('python3', ['-I', '-B', '-c', 'import json,sys; print(json.dumps(json.load(sys.stdin), ensure_ascii=False))'],
      { input: JSON.stringify(receipt), encoding: 'utf8' })
    : JSON.stringify(receipt) + '\n';
  const result = await reapLegacyScriptRuns(pool, {
    execFileFn(_file, args, _options, done) {
      const nonce = args.at(-1).match(/---OUT-([a-f0-9]+)---/)[1];
      done(null, `EXIT=1\nTIMEDOUT=0\n---OUT-${nonce}---\n${stdout}\n---ERR-${nonce}---\n`);
    },
  });
  expect(result).toEqual({ reaped: 1, failed: 1, completed: 0, retried: 0 });
  const saved = await task();
  expect(saved.status).toBe('failed');
  expect(saved.error_message).toContain('业务阻断');
  expect(saved.payload.script_attempts).toMatchObject([{ run_id: run.runId, exit_code: 1 }]);
  expect(saved.payload.next_run_at).toBeUndefined();
  expect(JSON.parse(saved.result.script.stdout)).toEqual(receipt);
  expect(saved.result.script.artifacts).toHaveLength(2);
  const history = await runs();
  expect(history).toMatchObject([{ status: 'failed', result: { business_receipt: { status: '业务阻断' },
    exit_code: 1, artifacts: saved.result.script.artifacts } }]);
  if (receipt.blockers) expect(history[0].result.business_receipt.blockers).toEqual(receipt.blockers);
  expect(await settle()).toBe('skipped');
  expect(await task()).toEqual(saved);
  expect(await runs()).toEqual(history);
  expect(await events()).toMatchObject([{ payload: { will_retry: false } }]);
});

it.each([
  ['非定时', () => { row.trigger_source = 'manual'; }],
  ['定时身份冲突', () => { row.recurring_task_id = randomUUID(); }],
  ['其他技能', () => { row.payload.commerce_skill = 'other'; }],
  ['其他活动', () => { row.payload.commerce_activity = 'publish'; }],
  ['无版本证据', () => { delete row.payload.commerce_evidence_revision; }],
  ['任务不符', () => { receipt.task_id = randomUUID(); }],
  ['运行冲突', () => { receipt.run_id = 'previous'; }],
  ['活动不符', () => { receipt.activity = 'publish'; }],
  ['回执退出码类型错误', () => { receipt.exit = '1'; }],
  ['其他状态', () => { receipt.status = '失败'; }],
  ['普通失败', () => ({ stdout: '业务阻断' })],
  ['日志夹带回执', () => ({ stdout: 'log\n' + JSON.stringify(receipt) })],
  ['多份回执', () => ({ stdout: [receipt, receipt].map(r => JSON.stringify(r)).join('\n') })],
  ['多行对象', () => ({ stdout: JSON.stringify(receipt, null, 2) })],
  ['字段带空格', () => { receipt.status = '业务 阻断'; }],
  ['同名键冲突', () => ({ stdout: '{"status":"失败",' + JSON.stringify(receipt).slice(1) })],
  ['仅标准错误', () => ({ stderr: JSON.stringify(receipt), stdout: '' })],
  ['stderr 同时有错误', () => ({ stderr: 'transport failure' })],
  ['收割尾部可能截断', () => {
    const json = JSON.stringify(receipt);
    return { stdout: ' '.repeat(SCRIPT_LIMITS.MAX_STDOUT_BYTES - Buffer.byteLength(json)) + json };
  }],
  ['日志截断', () => ({ logs_truncated: true })],
  ['运行故障', () => ({ failureCode: 'worker_error' })],
  ['空原因对象', () => { receipt.blockers = {}; }],
  ['空原因列表', () => { receipt.blockers = { review: [] }; }],
  ['错误原因类型', () => { receipt.blockers = { market: '缺角色回执' }; }],
  ['未知角色', () => { receipt.blockers = { other: ['缺角色回执'] }; }],
  ['夹带未知原因', () => { receipt.blockers = { market: ['缺角色回执', '网络故障'] }; }],
  ['角色键重复', () => ({ stdout: JSON.stringify(receipt).slice(0, -1)
    + ',"blockers":{"review":[],"review":["缺角色回执"]}}' })],
  ['第六字段', () => { receipt.blockers = { review: ['缺角色回执'] }; receipt.extra = 1; }],
  ['其他退出码', () => ({ exit: 2 })],
  ['超时', () => ({ timedOut: true })],
])('%s 仍按原策略重试', async (_name, change) => {
  const input = change();
  expect(await settle(input)).toBe('retried');
  expect(await task()).toMatchObject({ status: 'queued', payload: { script_run_id: null, next_run_at: expect.any(String) } });
  expect(await runs()).toMatchObject([{ status: input?.timedOut ? 'timeout' : 'failed' }]);
  expect(await events()).toMatchObject([{ payload: { will_retry: true } }]);
});

it('已换运行的旧回调不能终结新运行', async () => {
  await pool.query("UPDATE tasks SET payload=payload||$1::jsonb", [{ script_run_id: `script-${row.id}-a2` }]);
  const current = await task();
  expect(await settle()).toBe('skipped');
  expect(await task()).toEqual(current);
  expect(await events()).toEqual([]);
});

it('过期租约仍由原回收器判失联，迟到回执不覆盖原因', async () => {
  await setBrainLease(pool, row.id, 60);
  await pool.query("UPDATE task_leases SET lease_until=now()-interval '1 hour'");
  expect(await reapExpiredLeases(pool, { probe: async () => 'dead' })).toMatchObject({ failed: 1 });
  const expired = await task();
  expect(expired.error_message).toMatch(/^lease_expired:/);
  expect(await settle()).toBe('skipped');
  expect(await task()).toEqual(expired);
  expect(await events()).toEqual([]);
});

it('角色原因与环境值重叠时任务和运行证据均脱敏', async () => {
  row.payload.env = { TASK_SECRET: '角色回执' };
  receipt.blockers = { review: ['缺角色回执'] };
  expect(await settle()).toBe('failed');
  const [history] = await runs();
  expect(history.result.business_receipt.blockers).toEqual({ review: ['缺***'] });
  expect(JSON.stringify([history, (await task()).result])).not.toContain('角色回执');
});
