import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../run-definition-binding.js', () => ({ getRunDefinitionBinding: vi.fn() }));
vi.mock('../span-ingestion.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeSpans: vi.fn(async () => []),
}));

import { receiveCommanderEvent } from '../commander-v2-feedback.js';
import { digest } from '../commander-v2-contract.js';
import { getRunDefinitionBinding } from '../run-definition-binding.js';
import { writeSpans } from '../span-ingestion.js';

beforeEach(() => vi.clearAllMocks());

function fixture({ shell = false, by = shell ? 'shell' : 'agent' } = {}) {
  const taskId = randomUUID();
  const path = { reference_id: randomUUID(), activity_id: randomUUID(), activity_definition_version_id: randomUUID() };
  const envelope = {
    protocol: 'commander-v2', run_id: `wfd-${randomUUID()}`, task_id: taskId, attempt: 1, owner_epoch: 2,
    definition: { workflow_id: randomUUID(), workflow_definition_version_id: randomUUID(),
      runtime_snapshot_sha256: 'a'.repeat(64), attempt_key: 'fixture-attempt', expected_path: [path] },
  };
  const control = { phase: 'blocked', resume_condition: 'official_child_wait_or_delivery',
    execution_stopped: false, last_seq: 12, envelope };
  const task = { id: taskId, status: 'in_progress', result: { workflow_control: control } };
  const events = [];
  const db = { query: vi.fn(async (sql, args = []) => {
    if (sql.startsWith('SELECT * FROM tasks')) return { rows: [structuredClone(task)] };
    if (sql.startsWith('SELECT payload FROM task_events')) {
      return { rows: events.filter((p) => p.run_id === args[1] && String(p.seq) === args[2]).map((payload) => ({ payload })) };
    }
    if (sql.startsWith('INSERT INTO task_events')) { events.push(JSON.parse(args[2])); return { rows: [] }; }
    if (sql.startsWith('UPDATE tasks SET result=')) { task.result.workflow_control = JSON.parse(args[1]); return { rows: [] }; }
    return { rows: [] };
  }), release: vi.fn() };
  getRunDefinitionBinding.mockResolvedValue({ binding: { id: randomUUID() }, activities: [{
    id: path.activity_definition_version_id, activity_id: path.activity_id, payload: { contract: { by } },
  }] });
  const input = { protocol: envelope.protocol, run_id: envelope.run_id, attempt: envelope.attempt,
    owner_epoch: envelope.owner_epoch, seq: 13, type: 'activity_completed', data: {
      reference_id: path.reference_id, activity_id: path.activity_id,
      activity_definition_version_id: path.activity_definition_version_id,
      started_at: '2026-10-13T00:00:00Z', ended_at: '2026-10-13T00:01:00Z',
      outcome: 'completed', evidence: ['fixture:recorded'],
    } };
  return { taskId, task, input, events, db, pool: { connect: async () => db } };
}

it('接收旧 completed 活动事件时保留原始事实，未知验收不得计为成功', async () => {
  const f = fixture();
  const original = structuredClone(f.input);
  expect(await receiveCommanderEvent(f.pool, f.taskId, f.input)).toMatchObject({ accepted: true, seq: 13 });
  expect(f.input).toEqual(original);
  expect(f.events).toEqual([{ ...original, sha256: digest(original) }]);
  expect(writeSpans).toHaveBeenCalledTimes(1);
  expect(writeSpans.mock.calls[0][1][0].normalized.outcome).toBe('unknown');
  expect(writeSpans.mock.calls[0][1][0].normalized.evidence).toMatchObject({
    '0': 'fixture:recorded', runtime_snapshot_sha256: 'a'.repeat(64),
  });
  expect(f.task.status).toBe('in_progress');
  expect(f.task.result.workflow_control).toMatchObject({ phase: 'blocked', execution_stopped: false, last_seq: 13 });
  expect(f.db.query.mock.calls.some(([sql]) => /device_locks|task_leases|status\s*=\s*'completed'/.test(sql))).toBe(false);

  expect(await receiveCommanderEvent(f.pool, f.taskId, structuredClone(original))).toMatchObject({ duplicate: true, seq: 13 });
  await expect(receiveCommanderEvent(f.pool, f.taskId, { ...original, seq: 15 })).rejects.toThrow('乱序');
  await expect(receiveCommanderEvent(f.pool, f.taskId, { ...original, seq: 14, owner_epoch: 1 })).rejects.toThrow('过期反馈');
  expect(f.events).toHaveLength(1);
  expect(writeSpans).toHaveBeenCalledTimes(1);
});

it('仅兼容旧结束事件，其他非法结果仍被拒绝', async () => {
  const f = fixture();
  await expect(receiveCommanderEvent(f.pool, f.taskId, { ...f.input, type: 'activity_started' })).rejects.toThrow('outcome must be one of');
  await expect(receiveCommanderEvent(f.pool, f.taskId, { ...f.input, data: { ...f.input.data, outcome: 'unrecognized' } })).rejects.toThrow('outcome must be one of');
  expect(f.events).toHaveLength(0);
  expect(writeSpans).not.toHaveBeenCalled();
  expect(f.db.query.mock.calls.filter(([sql]) => sql === 'ROLLBACK')).toHaveLength(2);
});

it.each(['agent','shell'])('冻结 %s 活动保留现行结果、事件及摘要', async by => {
  for (const outcome of ['pass','fail','skipped','unknown']) {
    vi.clearAllMocks();
    const f = fixture({by});
    const evidence = outcome === 'skipped' ? {skip_reason:'fixture'} : {source:'original'};
    const input = {...f.input, data:{...f.input.data, outcome, evidence}};
    const original = structuredClone(input);
    expect(await receiveCommanderEvent(f.pool, f.taskId, input)).toMatchObject({accepted:true, seq:13});
    expect(input).toEqual(original);
    expect(f.events).toEqual([{...original, sha256:digest(original)}]);
    expect(writeSpans).toHaveBeenCalledTimes(1);
    expect(writeSpans.mock.calls[0][1][0].normalized.outcome).toBe(outcome);
    expect(f.db.query.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(true);
  }
});

it.each(['owner','sequence'])('身份或顺序无效时拒绝旧结果 %s', async kind => {
  const f=fixture();
  if (kind === 'owner') f.input.owner_epoch += 1;
  else f.input.seq += 1;
  await expect(receiveCommanderEvent(f.pool,f.taskId,f.input)).rejects.toMatchObject({status:409});
  expect(getRunDefinitionBinding).not.toHaveBeenCalled();
  expect(writeSpans).not.toHaveBeenCalled();
  expect(f.events).toHaveLength(0);
  expect(f.db.query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
});

it('缺少冻结执行类型不得按旧 Agent 处理', async () => {
  const f=fixture({by:null});
  await expect(receiveCommanderEvent(f.pool,f.taskId,f.input)).rejects.toMatchObject({status:422});
  expect(f.events).toHaveLength(0);
  expect(writeSpans).not.toHaveBeenCalled();
});

it('shell 活动不适用 agent 历史结果兼容', async () => {
  const f = fixture({ shell: true });
  await expect(receiveCommanderEvent(f.pool, f.taskId, f.input)).rejects.toThrow('outcome must be one of');
  expect(f.events).toHaveLength(0);
  expect(writeSpans).not.toHaveBeenCalled();
});
