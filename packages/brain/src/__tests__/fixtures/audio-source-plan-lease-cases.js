import { expect } from 'vitest';
import { reapExpiredLeases } from '../../lib/task-lease.js';

export async function assertAudioPlanLeaseLifecycle({ db, post, get, url, task, claim, evaluation, replay }) {
  const claimer = claim.claimed_by;
  const previous = { claimer, claim_epoch: claim.claim_epoch };
  await expect(db.query("UPDATE tasks SET status='queued' WHERE id=$1", [task.id]))
    .rejects.toMatchObject({ code: '23514', message: 'audio_source_plan_status_unsupported' });
  const release = await post(url + '/lease/release', previous);
  expect(release.status, release.text).toBe(200);
  expect(release.body).toEqual({ released: true });
  const read = await get(url);
  expect(read.body).toMatchObject({ id: task.id, status: 'queued', claimed_by: null, claimed_at: null });
  expect(read.body.status_history.at(-1)).toMatchObject({ from: 'in_progress', to: 'queued', source: 'lease_release' });
  const lease = (await db.query('SELECT released_at FROM task_leases WHERE task_id=$1', [task.id])).rows[0];
  expect(lease?.released_at).toBeInstanceOf(Date);

  const replayed = await replay();
  expect(replayed.status, replayed.text).toBe(200);
  expect(replayed.body).toMatchObject({ id: task.id, status: 'queued', deduplicated: true });
  const claimBody = { claimer, start: true, lease_seconds: 300 };
  const next = await post(url + '/claim', claimBody);
  expect(next.status, next.text).toBe(200);
  expect(next.body.claim_epoch).not.toBe(previous.claim_epoch);
  expect((await post(url + '/plan-evaluate', { ...evaluation, claim_epoch: next.body.claim_epoch })).body).toMatchObject({ phase: 'planned' });
  expect((await post(url + '/plan-evaluate', evaluation)).status).toBe(409);
  expect((await post(url + '/heartbeat', previous)).status).toBe(409);
  expect((await post(url + '/lease/release', previous)).body).toEqual({ released: false });

  await db.query("UPDATE task_leases SET lease_until=clock_timestamp()-interval '1 second', requeue_count=3 WHERE task_id=$1", [task.id]);
  const current = { claimer, claim_epoch: next.body.claim_epoch };
  expect((await post(url + '/heartbeat', current)).status).toBe(409);
  expect((await post(url + '/plan-evaluate', { ...evaluation, claim_epoch: current.claim_epoch })).status).toBe(409);
  expect(await reapExpiredLeases(db)).toMatchObject({ requeued: 1, failed: 0 });
  expect((await get(url)).body).toMatchObject({ id: task.id, status: 'queued', claimed_by: null, claimed_at: null });
  const invalidExpiry = await post(url + '/claim', { ...claimBody, on_lease_expire: 'fail' });
  expect(invalidExpiry.status).toBe(409);
  expect(invalidExpiry.body.error).toBe('audio_source_plan_expiry_invalid');
  expect((await post(url + '/claim', claimBody)).status).toBe(200);
}

export async function assertAudioPlanStatusWritesRejected({ patch, remove, taskId, get }) {
  const url = '/api/brain/tasks/' + taskId;
  const responses = [];
  for (const status of ['blocked', 'paused', 'failed', 'cancelled']) responses.push(await patch(url, { status }));
  responses.push(await patch('/api/brain/engine-status/tasks/' + taskId, { status: 'failed' }));
  responses.push(await remove(url));
  expect(responses.map(response => [response.status, response.body.error])).toEqual(
    responses.map(() => [409, 'audio_source_plan_status_unsupported']),
  );
  expect((await get(url)).body).toMatchObject({ id: taskId, status: 'queued', claimed_by: null, claimed_at: null });
}
