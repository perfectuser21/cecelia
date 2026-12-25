import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { directorChanged } from './director-inputs.js';
import { readCurrent } from './director-delivery.js';
import { canReadDeploymentSettlement } from './deploy-retention-runtime.js';

const run = promisify(execFile);
const sha = z.string().regex(/^[a-f0-9]{40}$/);

function refuse(code) {
  throw Object.assign(new Error(code), { code });
}

async function readDeployment() {
  const response = await fetch('http://127.0.0.1:5221/api/brain/deploy/status', {
    redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) refuse('DIRECTOR_RELEASE_UNVERIFIED');
  return response.json();
}

const exercise = String.raw`
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { managementTools, registerManagement } from './src/director-management.js';
import { readTools } from './src/director-reads.js';

const [task_id, project_id, head_sha, number, merge_sha, director_sha] = process.argv.slice(2);
const get = async path => {
  const response = await fetch('http://127.0.0.1:5221/api/brain/' + path, {
    redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  return response.json();
};
const project = await get('projects/' + project_id);
assert.equal(project.id, project_id);
const row = await get('tasks/' + task_id);
assert.equal(row.project_id, project_id);
assert.equal(row.id, task_id);
assert.equal(row.result.ship_candidate.head_sha, head_sha);
assert.equal(row.result.ship_candidate.pr_number, Number(number));
const registry = managementTools({
  DIRECTOR_MANAGEMENT_READS: '1', DIRECTOR_AREA_ID: project.area_id,
  DIRECTOR_CREATE_PROJECT: '1', DIRECTOR_QUEUE_CODEX: '1',
  DIRECTOR_CODEX_PROJECT_ID: project_id, DIRECTOR_CODEX_MAP_NODE: 'F1',
});
const server = new McpServer({ name: 'director-proof', version: '1' });
registerManagement(server, registry);
const client = new Client({ name: 'director-proof', version: '1' });
const [caller, receiver] = InMemoryTransport.createLinkedPair();
await server.connect(receiver);
await client.connect(caller);
const { tools } = await client.listTools();
await client.close();
const reversible = ['create_project', 'block_task', 'unblock_task', 'set_task_priority'];
const guarded = ['enqueue_codex_task', 'submit_owner_decision'];
for (const name of [...reversible, ...guarded]) {
  const tool = tools.find(t => t.name === name);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, guarded.includes(name));
  assert.ok(tool.inputSchema.required.includes('confirm'));
}
const reader = readTools({ areaId: project.area_id, task: async () => row }).get_task_result;
const automation = { head_sha, pr_number: Number(number), merge_sha, director_sha };
const args = reader.inputSchema.parse({ project_id, task_id, automation });
assert.deepEqual(args.automation, automation);
await assert.rejects(reader.run(args), /无法按指定候选自动读取/);
process.stdout.write(JSON.stringify({ reversible: reversible.length, protected: guarded.length, automationDenied: true }));
`;

async function probeHost({ task, merge, brain, version, invocation }) {
  const { head_sha, pr_number } = task.result.ship_candidate;
  const command = `set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1
cd /root/cecelia
test "$(git rev-parse HEAD)" = ${brain}
git merge-base --is-ancestor ${merge} ${version}
git merge-base --is-ancestor ${version} ${brain}
git merge-base --is-ancestor ${brain} refs/remotes/origin/main
root=/mnt/openclaw_data/cecelia-director/${version}
test "$(readlink -f /opt/cecelia-director/current)" = "$root"
git ls-tree -r ${version} -- package.json package-lock.json packages/mcp-readonly/package.json packages/mcp-readonly/director.js packages/mcp-readonly/src |
while IFS=$'\\t' read -r entry file; do
  test -f "$root/$file" && test ! -L "$root/$file" || exit 1
  test "$(git hash-object --no-filters "$root/$file")" = "\${entry##* }"
done
cd "$root/packages/mcp-readonly"
runuser -u cecelia-director -- env -i /usr/bin/node --input-type=module - ${task.id} ${task.project_id} ${head_sha} ${pr_number} ${merge} ${version} <<'PROBE'
${exercise}
PROBE
test "$(systemctl show -p InvocationID --value cecelia-director.service)" = ${invocation}
test "$(readlink -f /opt/cecelia-director/current)" = "$root"
test "$(git -C /root/cecelia rev-parse HEAD)" = ${brain}`;
  const { stdout } = await run('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    'root@172.17.0.1', command,
  ], { timeout: 15000, maxBuffer: 65536 });
  return JSON.parse(stdout);
}

export async function verifyDirectorRuntime(task, pr, {
  env = process.env, observe = readCurrent, release = readDeployment, probe = probeHost, changed = directorChanged,
} = {}) {
  const brain = env.GIT_SHA;
  const merge = pr.mergeCommit?.oid;
  const candidate = task.result?.ship_candidate;
  if (env.ENV_REGION !== 'us' || ![brain, merge, pr.headRefOid].every(value => sha.safeParse(value).success)
    || candidate?.repo !== 'perfectuser21/cecelia' || candidate.task_id !== task.id
    || candidate.pr_url !== pr.url || pr.url !== 'https://github.com/perfectuser21/cecelia/pull/' + candidate.pr_number
    || candidate.head_sha !== pr.headRefOid || !Number.isSafeInteger(candidate.pr_number) || candidate.pr_number < 1
    || ![task.id, task.project_id].every(value => z.uuid().safeParse(value).success)) refuse('DIRECTOR_REQUEST_MISMATCH');
  const deployment = await release().catch(() => refuse('DIRECTOR_RELEASE_UNVERIFIED'));
  const receipt = deployment?.settlement;
  if (deployment?.settled !== true || !canReadDeploymentSettlement(deployment.status) || deployment.git_sha !== brain
    || receipt?.git_sha !== brain || receipt.outcome !== 'success' || receipt.business_readback?.status !== 'passed'
    || !z.uuid().safeParse(receipt.deployment_id).success
    || !(Date.parse(receipt.confirmed_at) >= Date.parse(pr.mergedAt) && Date.parse(receipt.confirmed_at) <= Date.now())) {
    refuse('DIRECTOR_RELEASE_UNVERIFIED');
  }
  try {
    const { version, invocation } = await observe(task.id);
    sha.parse(version);
    z.string().regex(/^[a-f0-9]{32}$/).parse(invocation);
    if (changed(version, brain, env.REPO_ROOT)) refuse('DIRECTOR_RUNTIME_UNVERIFIED');
    const checks = await probe({ task, merge, brain, version, invocation });
    if (checks.reversible !== 4 || checks.protected !== 2 || checks.automationDenied !== true) refuse('DIRECTOR_RUNTIME_UNVERIFIED');
    return {
      director_sha: version, brain_sha: brain, deployment_id: receipt.deployment_id,
      confirmed_at: receipt.confirmed_at, invocation, checks, checked_at: new Date().toISOString(),
    };
  } catch {
    refuse('DIRECTOR_RUNTIME_UNVERIFIED');
  }
}
