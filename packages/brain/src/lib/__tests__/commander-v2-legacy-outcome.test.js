import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../run-definition-binding.js', () => ({ getRunDefinitionBinding: vi.fn() }));
vi.mock('../span-ingestion.js', async (importOriginal) => ({
  ...await importOriginal(),
  writeSpans: vi.fn(async () => ({ inserted: 1, skipped: 0 })),
}));

import { receiveCommanderEvent } from '../commander-v2-feedback.js';
import { digest } from '../commander-v2-contract.js';
import { getRunDefinitionBinding } from '../run-definition-binding.js';
import { writeSpans } from '../span-ingestion.js';

const activityId = '11111111-1111-4111-8111-111111111111';
const activityVersionId = '22222222-2222-4222-8222-222222222222';
const referenceId = '33333333-3333-4333-8333-333333333333';
const workflowId = '44444444-4444-4444-8444-444444444444';
const workflowVersionId = '55555555-5555-4555-8555-555555555555';
const bindingId = '66666666-6666-4666-8666-666666666666';

function fixture(outcome = 'completed') {
  const envelope = {
    protocol: 'commander-v2', run_id: 'wfd-historical', attempt: 1, owner_epoch: 7,
    definition: {
      workflow_id: workflowId, workflow_definition_version_id: workflowVersionId,
      runtime_snapshot_sha256: 'a'.repeat(64), attempt_key: 'attempt-1',
      expected_path: [{ reference_id: referenceId, activity_id: activityId, activity_definition_version_id: activityVersionId }],
    },
  };
  const task = { status: 'in_progress', result: { workflow_control: { phase: 'blocked', last_seq: 12, envelope } } };
  const input = {
    protocol: envelope.protocol, run_id: envelope.run_id, attempt: envelope.attempt, owner_epoch: envelope.owner_epoch,
    seq: 13, type: 'activity_completed', data: {
      activity_id: activityId, reference_id: referenceId,
      started_at: '2026-10-13T00:00:00Z', ended_at: '2026-10-13T00:01:00Z',
      outcome, evidence: outcome === 'completed' ? [{ ref: 'legacy:original' }] : outcome === 'skipped' ? { skip_reason: 'fixture' } : { source: 'original' },
    },
  };
  const db = {
    query: vi.fn(async (sql) => ({ rows: sql.includes('SELECT * FROM tasks') ? [task] : [] })),
    release: vi.fn(),
  };
  getRunDefinitionBinding.mockResolvedValue({
    binding: { id: bindingId },
    activities: [{ id: activityVersionId, activity_id: activityId, payload: { contract: { by: 'shell' } } }],
  });
  return { input, db, pool: { connect: vi.fn(async () => db) } };
}

describe('历史 Commander 活动反馈', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each([
    ['completed', 'unknown'],
    ['pass', 'pass'],
    ['fail', 'fail'],
    ['skipped', 'skipped'],
    ['unknown', 'unknown'],
  ])('原始结果 %s 入账为 %s，保留原始事件及摘要', async (original, expected) => {
    const { input, db, pool } = fixture(original);
    const frozen = structuredClone(input);
    const receipt = await receiveCommanderEvent(pool, 'historical-task', input);
    expect(receipt).toMatchObject({ accepted: true, seq: 13 });
    expect(input).toEqual(frozen);
    expect(writeSpans).toHaveBeenCalledTimes(1);
    expect(writeSpans.mock.calls[0][1][0].normalized.outcome).toBe(expected);
    const eventCall = db.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO task_events'));
    expect(JSON.parse(eventCall[1][2])).toEqual({ ...frozen, sha256: digest(frozen) });
    expect(db.query.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(true);
  });

  it('未知结果仍拒绝且事务回滚，不写事件或 span', async () => {
    const { input, db, pool } = fixture('invented');
    await expect(receiveCommanderEvent(pool, 'historical-task', input)).rejects.toThrow('outcome must be one of');
    expect(writeSpans).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO task_events'))).toBe(false);
    expect(db.query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
  });

  it('仅兼容 activity_completed，不放宽 activity_started 的结果校验', async () => {
    const { input, db, pool } = fixture();
    input.type = 'activity_started';
    await expect(receiveCommanderEvent(pool, 'historical-task', input)).rejects.toThrow('outcome must be one of');
    expect(writeSpans).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO task_events'))).toBe(false);
    expect(db.query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
  });

  it.each(['owner', 'sequence'])('身份或顺序无效时拒绝旧结果：%s', async (kind) => {
    const { input, db, pool } = fixture();
    if (kind === 'owner') input.owner_epoch += 1;
    else input.seq += 1;
    await expect(receiveCommanderEvent(pool, 'historical-task', input)).rejects.toMatchObject({ status: 409 });
    expect(getRunDefinitionBinding).not.toHaveBeenCalled();
    expect(writeSpans).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO task_events'))).toBe(false);
    expect(db.query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
  });
});
