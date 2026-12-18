import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { foundationHttpFixture } from '../fixtures/workflow-foundation-http.js';
import { authoringMutationError } from '../../workflow-authoring/task-guard.js';
import { preparedFoundationRun } from '../../workflow-foundation/contracts.js';

let fixture;
afterEach(async () => {
  vi.unstubAllEnvs();
  await fixture?.close();
  fixture = undefined;
});

async function nativeRun(options = {}) {
  const nativeActivityKeys = Array.from({ length: 10 }, (_, index) => 'activity_' + (index + 1));
  fixture = await foundationHttpFixture({ nativeChallenge: true, nativeActivityKeys, ...options });
  const { registration, release } = await fixture.publish();
  const submitted = await fixture.request('/workflow-foundation/tasks', {
    workflow_id: registration.workflow_id, release_id: release.id,
    input: { challenge: 'native-activity-progress' }, idempotency_key: randomUUID(),
  });
  expect(submitted.status).toBe(201);
  const taskId = submitted.body.task.id;
  const machine_id = 'fixture-host';
  const claimed = await fixture.request('/workflow-foundation/claim', { machine_id, task_id: taskId });
  expect(claimed.status).toBe(200);
  const { job } = claimed.body;
  const read = async () => (await fixture.pool.query(
    'SELECT status, result, updated_at FROM tasks WHERE id=$1', [taskId],
  )).rows[0];
  const report = (id, action, body = {}, options = {}, target = taskId) =>
    fixture.request('/workflow-foundation/tasks/' + target + '/activity-progress',
      { machine_id, run_id: job.run_id, id, action, ...body }, options);
  async function ready() {
    const runtime_revision = 'f'.repeat(64);
    const run = preparedFoundationRun(job, JSON.parse(fixture.profileDocument).contract, runtime_revision);
    const prepared = await fixture.request('/workflow-foundation/tasks/' + taskId + '/ready', {
      machine_id, run_id: job.run_id, profile_document: fixture.profileDocument, runtime_revision,
      definition_sha256: run.definition_sha256,
    });
    expect(prepared).toMatchObject({ status: 200, body: { run } });
    await fixture.pool.query("UPDATE tasks SET result = result || '{\"unrelated\":\"keep\"}'::jsonb WHERE id = $1", [taskId]);
  }
  return { taskId, job, read, report, ready };
}

it('受管 Worker 的十项实时报告顺序入账，并发重试不会推进版面时间或业务结果', async () => {
  const { job, read, report, ready } = await nativeRun();
  expect((await report('activity_1', 'start')).status).toBe(409);
  await ready();

  const first = await report('activity_1', 'start');
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ task_id: job.task_id, run_id: job.run_id, id: 'activity_1', action: 'start' });
  await expect(report('activity_1', 'delivered')).resolves.toMatchObject({ status: 200 });
  const second = await Promise.all([report('activity_2', 'start'), report('activity_2', 'start')]);
  expect(second.map(response => response.status)).toEqual([200, 200]);
  const atSecond = await read();
  expect(atSecond.result.activity_events).toEqual([
    { id: 'activity_1', action: 'start', source: 'native_agent' },
    { id: 'activity_1', action: 'delivered', source: 'native_agent' },
    { id: 'activity_2', action: 'start', source: 'native_agent' },
  ]);

  await fixture.pool.query("UPDATE tasks SET updated_at='2000-01-01' WHERE id=$1", [job.task_id]);
  expect((await report('activity_1', 'delivered')).status).toBe(200);
  expect((await read()).updated_at.toISOString()).toBe('2000-01-01T00:00:00.000Z');

  expect((await report('activity_2', 'fail')).status).toBe(200);
  for (let index = 3; index <= 10; index++) {
    expect((await report('activity_' + index, 'start')).status).toBe(200);
    expect((await report('activity_' + index, 'delivered')).status).toBe(200);
  }
  const final = await read();
  expect(final.status).toBe('in_progress');
  expect(final.result.activity_events).toHaveLength(20);
  expect(final.result.activity_events.at(-1)).toEqual({ id: 'activity_10', action: 'delivered', source: 'native_agent' });
  expect(final.result.unrelated).toBe('keep');
  expect(final.result.foundation_result).toBeUndefined();
  expect(final.result.foundation_reconciliation).toBeUndefined();
}, 30000);

it('拒绝无令牌、异单、异运行、未冻结、乱序、已有其他来源及终态上报', async () => {
  const { taskId, read, report, ready } = await nativeRun();
  await ready();
  expect((await report('activity_1', 'start', {}, { auth: false })).status).toBe(401);
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
  expect((await report('activity_1', 'start', {}, { auth: false })).status).toBe(503);
  vi.unstubAllEnvs();

  const attempts = [
    report('activity_1', 'start', { run_id: randomUUID() }),
    report('activity_1', 'start', { machine_id: 'other-host' }),
    report('activity_1', 'start', {}, {}, randomUUID()),
    report('unknown_activity', 'start'),
    report('activity_2', 'start'),
    report('activity_1', 'delivered'),
  ];
  expect((await Promise.all(attempts)).map(response => response.status)).toEqual([409, 409, 409, 409, 409, 409]);
  expect((await report('activity_1', 'pass')).status).toBe(400);
  expect((await report('activity_1', 'start', { evidence: 'business:fake' })).status).toBe(400);
  expect((await read()).result.activity_events).toBeUndefined();

  const legacy = [{ id: 'activity_1', action: 'start' }];
  await fixture.pool.query("UPDATE tasks SET result=result || $2::jsonb WHERE id=$1", [taskId, { activity_events: legacy }]);
  expect((await report('activity_1', 'start')).status).toBe(409);
  expect((await read()).result.activity_events).toEqual(legacy);

  await fixture.pool.query("UPDATE tasks SET status='completed', result=result - 'activity_events' WHERE id=$1", [taskId]);
  expect((await report('activity_1', 'start')).status).toBe(409);
  expect((await read()).result.activity_events).toBeUndefined();
}, 30000);


it('通用任务更新保护底座遥测，保留旧工作流的活动事件写入', () => {
  const patch = { result: { activity_events: [] } };
  const protocolTask = { payload: { commander_protocol: 'commander-foundation-v1' } };
  const runnerTask = { result: { foundation_runner: { run_id: randomUUID() } } };
  for (const task of [protocolTask, runnerTask]) {
    expect(authoringMutationError(task, patch)?.code).toBe('FOUNDATION_CONTROL_RESERVED');
    expect(authoringMutationError(task, { result: { summary: '进度之外的更新' } })).toBeNull();
  }
  expect(authoringMutationError({ payload: { commander_protocol: 'commander-v2' } }, patch)).toBeNull();
});

it.each(['fail', 'delivered'])('源活动 %s 后只允许冻结收尾，未执行活动不得补报', async outcome => {
  const { job, read, report, ready } = await nativeRun({ nativeFinalizer: true });
  await ready();
  expect((await report('activity_10', 'start')).status).toBe(409);
  expect((await report('activity_1', 'start')).status).toBe(200);
  expect((await report('activity_10', 'start')).status).toBe(409);
  expect((await report('activity_1', outcome)).status).toBe(200);
  expect((await report('activity_4', 'start')).status).toBe(409);
  expect((await report('activity_10', 'start', { run_id: randomUUID() })).status).toBe(409);
  expect((await report('activity_10', 'start')).status).toBe(200);
  expect((await report('activity_2', 'start')).status).toBe(409);
  expect((await report('activity_10', 'delivered')).status).toBe(200);
  expect((await report('activity_10', 'delivered')).body.replayed).toBe(true);
  expect((await report('activity_2', 'start')).status).toBe(409);
  expect((await read()).result.activity_events).toEqual([
    { id: 'activity_1', action: 'start', source: 'native_agent' },
    { id: 'activity_1', action: outcome, source: 'native_agent' },
    { id: 'activity_10', action: 'start', source: 'native_agent', phase: 'finalize' },
    { id: 'activity_10', action: 'delivered', source: 'native_agent', phase: 'finalize' },
  ]);
  await fixture.pool.query("UPDATE tasks SET status='blocked' WHERE id=$1", [job.task_id]);
  expect((await report('activity_10', 'delivered')).status).toBe(409);
}, 30000);
