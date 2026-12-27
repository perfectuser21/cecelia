import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { directorChanged } from './director-inputs.js';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./director-machine-consumer.js', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const sha = /^[a-f0-9]{40}$/;

async function callHost({ version, invocation, brain, area_id, consumer_sha256 }, payload) {
  const command = `set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1
cd /root/cecelia
test "$(git show ${brain}:packages/brain/src/lib/director-machine-consumer.js | sha256sum | cut -d' ' -f1)" = ${consumer_sha256}
git merge-base --is-ancestor ${version} ${brain}
git cat-file -e ${version}:packages/mcp-readonly/src/director-management.js
git merge-base --is-ancestor ${brain} refs/remotes/origin/main
root=/mnt/openclaw_data/cecelia-director/${version}
unit=cecelia-director.service
pid=$(systemctl show -p MainPID --value "$unit")
live() {
  systemctl is-active --quiet "$unit"
  test "$(systemctl show -p MainPID --value "$unit")" = "$pid"
  test "$(systemctl show -p InvocationID --value "$unit")" = ${invocation}
  test "$(readlink -f /opt/cecelia-director/current)" = "$root"
  test "$(readlink -f /proc/$pid/cwd)" = "$root/packages/mcp-readonly"
  test "$(readlink -f /proc/$pid/exe)" = /usr/bin/node
  test "$(stat -c %U /proc/$pid)" = cecelia-director
  grep -qzx DIRECTOR_MANAGEMENT_READS=1 "/proc/$pid/environ"
  grep -qzx DIRECTOR_AREA_ID=${area_id} "/proc/$pid/environ"
}
live
git ls-tree -r ${version} -- package.json package-lock.json packages/mcp-readonly/package.json packages/mcp-readonly/director.js packages/mcp-readonly/src |
while IFS=$'\\t' read -r entry file; do
  test -f "$root/$file" && test ! -L "$root/$file" || exit 1
  test "$(git hash-object --no-filters "$root/$file")" = "\${entry##* }"
done
cd "$root/packages/mcp-readonly"
runuser -u cecelia-director -- env -i DIRECTOR_MANAGEMENT_READS=1 DIRECTOR_AREA_ID=${area_id} /usr/bin/node src/director-management.js
live
git -C /root/cecelia merge-base --is-ancestor ${brain} refs/remotes/origin/main`;
  const response = run('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    'root@172.17.0.1', command,
  ], { timeout: 15000, maxBuffer: 65536 });
  response.child.stdin.on('error', () => response.child.kill());
  response.child.stdin.end(JSON.stringify(payload));
  return (await response).stdout;
}

function checkProcess(pid, uid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && uid > 0);
  if (process.platform === 'linux') {
    const status = readFileSync('/proc/' + pid + '/status', 'utf8');
    assert.equal(Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]), process.pid);
    assert.equal(Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]), uid);
    assert.deepEqual(readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0'), [process.execPath, script, '']);
  }
}

export async function readMachineResult(task, pr, { version, invocation, completion }, {
  env = process.env, changed = directorChanged, call = callHost, uid = 1001,
} = {}) {
  const brain = env.GIT_SHA;
  const { id: task_id, area_id, project_id, title, status } = task;
  const { head_sha, pr_number, pr_url } = task.result.ship_candidate;
  const merge_sha = pr.mergeCommit?.oid;
  if (call === callHost) {
    assert.equal(process.platform, 'linux');
    assert.match(readFileSync('/etc/passwd', 'utf8'), /^cecelia:[^:]*:1001:/m);
  }
  assert.equal(env.ENV_REGION, 'us');
  assert.equal(area_id, 'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358');
  assert.equal(project_id, 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1');
  assert.match(invocation, /^[a-f0-9]{32}$/);
  for (const value of [version, brain, merge_sha, head_sha]) assert.match(value, sha);
  assert.equal(changed(version, brain, env.REPO_ROOT), false);
  assert.equal(pr.state, 'MERGED');
  assert.equal(pr.headRefOid, head_sha);
  assert.equal(pr.url, pr_url);
  assert.ok(Date.parse(pr.mergedAt) <= Date.now());
  assert.equal(completion.ship_terminal.task_id, task_id);
  assert.equal(completion.ship_terminal.merge_sha, merge_sha);
  assert.deepEqual(completion.ship_terminal.pending_criteria, []);
  assert.equal(completion.handoff.task_id, task_id);
  assert.equal(completion.handoff.verdict, 'PASS');
  const target = { task_id, area_id, project_id, head_sha, merge_sha, pr_number, pr_url, title, status };
  const receipt_id = randomUUID();
  const consumer_sha256 = hash(readFileSync(script));
  const child = fork(script, [], { env: {}, timeout: 20000, execArgv: [], silent: true });
  const exit = once(child, 'close');
  let proof;
  let stdout = '';
  child.stderr.resume();
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.once('message', async request => {
    try {
      assert.deepEqual(request, { name: 'get_task_result', arguments: { project_id, task_id } });
      checkProcess(child.pid, uid);
      const text = await call({ version, invocation, brain, area_id, consumer_sha256 }, { request, completion });
      checkProcess(child.pid, uid);
      proof = { consumer_pid: child.pid, consumer_uid: uid, receipt_id, result_sha256: hash(text) };
      child.send(text);
    } catch {
      child.kill();
    }
  });
  child.send({ target, receipt_id });
  const [code] = await exit;
  assert.equal(code, 0, '独立消费者未完成读取');
  assert.ok(proof);
  const ack = JSON.parse(stdout);
  assert.deepEqual(ack, proof);
  assert.equal(hash(readFileSync(script)), consumer_sha256);
  const receipt = {
    mode: 'machine_consumer', user_read: false, channel: 'project_task',
    task_id, project_id, head_sha, pr_number, merge_sha, director_sha: version,
    brain_sha: brain, invocation, consumer_sha256, ...ack, delivered_at: new Date().toISOString(),
  };
  process.stdout.write('director.consume ' + JSON.stringify(receipt) + '\n');
  return receipt;
}
