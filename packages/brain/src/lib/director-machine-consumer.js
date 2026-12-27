import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';

if (process.getuid() === 0) {
  process.setgroups([]);
  process.setgid(1001);
  process.setuid(1001);
}
const [{ target, receipt_id }] = await once(process, 'message');
const { task_id, project_id, area_id, head_sha, merge_sha, pr_number, pr_url } = target;
process.send({ name: 'get_task_result', arguments: { project_id, task_id } });
const [text] = await once(process, 'message');
const { task, result } = JSON.parse(text);
assert.equal(task.id, task_id);
assert.equal(task.area_id, area_id);
assert.equal(task.project_id, project_id);
assert.equal(task.status, target.status);
assert.equal(task.task_type, 'codex_dev');
assert.equal(task.title, target.title);
assert.deepEqual(result, {
  ship_candidate: { task_id, repo: 'perfectuser21/cecelia', head_sha, pr_number, pr_url, pr_state: 'OPEN' },
  merge: { head_sha, merge_sha, pr_number },
  handoff: { task_id, verdict: 'PASS' },
  ship_terminal: { pr_state: 'MERGED', merge_sha, pending_count: 0 },
  missing: [],
});
process.stdout.write(JSON.stringify({
  consumer_pid: process.pid, consumer_uid: process.getuid(), receipt_id,
  result_sha256: createHash('sha256').update(text).digest('hex'),
}));
