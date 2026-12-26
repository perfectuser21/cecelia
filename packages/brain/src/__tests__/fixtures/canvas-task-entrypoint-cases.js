import { expect } from 'vitest';

export async function verifyCanvasDispatchNow({ http, db, token, launch, anchor, record, makeCanvasTask, makeOrdinaryTask }) {
  const canvasDevice = 'canvas-dispatch-now-fixture';
  const ordinaryDevice = 'cecelia-dispatch-now-fixture';
  await db.query('INSERT INTO device_locks(device_name) SELECT unnest($1::text[])', [
    [canvasDevice, ordinaryDevice],
  ]);
  const canvas = await makeCanvasTask({ anchor, device_serial: canvasDevice, resource_health_override: true });
  const legacy = await makeOrdinaryTask({ anchor, device_serial: ordinaryDevice, resource_health_override: true });
  const { rows: [ordinary] } = await db.query(
    "INSERT INTO tasks(title, task_type, status, payload) VALUES ('普通派发对照', 'research', 'queued', $1) RETURNING id",
    [{ anchor, device_serial: ordinaryDevice, resource_health_override: true }],
  );
  launch.mockClear().mockResolvedValue({ success: true, runId: 'isolated-launch-stub' });
  const readTask = async id => (await db.query(
    'SELECT status, claimed_by, started_at FROM tasks WHERE id=$1', [id],
  )).rows[0];
  const readLock = async device => (await db.query(
    'SELECT locked_by FROM device_locks WHERE device_name=$1', [device],
  )).rows[0].locked_by;
  async function dispatch(id, device) {
    const response = await http.post('/api/brain/dispatch-now')
      .set('X-Internal-Token', token).send({ task_id: id });
    record({
      path: '/dispatch-now', task_id: id, status: response.status, body: response.body,
      readback: await readTask(id), device_lock_owner: await readLock(device),
      executor_calls: launch.mock.calls.map(([task]) => task.id),
    });
    return response;
  }

  const denied = await http.post('/api/brain/dispatch-now')
    .set('X-Internal-Token', token).send({ task_id: legacy.id });
  expect(denied.status).toBe(409);
  expect(denied.body.error).toBe('coding_dispatch_denied');
  expect(await readTask(legacy.id)).toEqual({ status: 'queued', claimed_by: null, started_at: null });
  expect(await readLock(ordinaryDevice)).toBeNull();
  const control = await dispatch(ordinary.id, ordinaryDevice);
  expect(control.status).toBe(200);
  expect(control.body).toMatchObject({ success: true, runId: 'isolated-launch-stub' });
  expect(await readTask(ordinary.id)).toMatchObject({ status: 'in_progress', started_at: expect.any(Date) });
  expect(await readLock(ordinaryDevice)).toBe(ordinary.id);
  const rejected = await dispatch(canvas.id, canvasDevice);
  expect(rejected.status, JSON.stringify(rejected.body)).toBe(409);
  expect(rejected.body.error).toBe('agent_repo_unsupported');
  expect(await readTask(canvas.id)).toEqual({ status: 'queued', claimed_by: null, started_at: null });
  expect(await readLock(canvasDevice)).toBeNull();
  expect(launch.mock.calls.map(([task]) => task.id)).toEqual([ordinary.id]);
}

export async function verifyCanvasExecutionCallbacks({ http, db, token, record, makeCanvasTask, makeOrdinaryTask, claimCanvasTask }) {
  const { processExecutionCallback } = await import('../../callback-processor.js');
  const ledger = async id => (await db.query(
    `SELECT status, claimed_by, claimed_at, (SELECT count(*)::int FROM callback_queue WHERE task_id=tasks.id) AS queue_rows
       FROM tasks WHERE id=$1`, [id],
  )).rows[0];
  async function callbacks(targets) {
    const [httpTask, queueTask] = targets;
    const [response, queued] = await Promise.allSettled([
      http.post('/api/brain/execution-callback').set('X-Internal-Token', token)
        .send({ task_id: httpTask.id, status: 'running' }),
      processExecutionCallback({ task_id: queueTask.id, status: 'running' }, db),
    ]);
    record({
      path: '/execution-callback', task_id: httpTask.id,
      status: response.value?.status, body: response.value?.body, readback: await ledger(httpTask.id),
    }, {
      path: 'processExecutionCallback', task_id: queueTask.id,
      status: queued.reason?.statusCode, error: queued.reason?.message, result: queued.value,
      readback: await ledger(queueTask.id),
    });
    return [response, queued];
  }

  const control = await Promise.all([makeOrdinaryTask(), makeOrdinaryTask()]);
  const [httpControl, queueControl] = await callbacks(control);
  expect(httpControl.value?.status).toBe(200);
  expect(httpControl.value?.body.new_status).toBe('in_progress');
  expect(queueControl.value).toMatchObject({ success: true, newStatus: 'in_progress' });
  for (const { id } of control) expect((await ledger(id)).status).toBe('in_progress');

  const canvas = await Promise.all([makeCanvasTask(), makeCanvasTask()]);
  for (const { id } of canvas) await claimCanvasTask(id, 'canvas-headed-callback-owner');
  const before = await Promise.all(canvas.map(({ id }) => ledger(id)));
  const [httpResult, queueResult] = await callbacks(canvas);
  expect(httpResult.value?.status).toBe(409);
  expect(httpResult.value?.body.error).toBe('agent_repo_unsupported');
  expect(queueResult.reason).toMatchObject({ statusCode: 409, message: 'agent_repo_unsupported' });
  expect(await Promise.all(canvas.map(({ id }) => ledger(id)))).toEqual(before);
  expect(before).toEqual(canvas.map(() => ({
    status: 'queued', claimed_by: 'canvas-headed-callback-owner', claimed_at: expect.any(Date), queue_rows: 0,
  })));
}
