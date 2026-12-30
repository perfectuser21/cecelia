import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { directorChanged } from './director-inputs.js';
import { projectlessCandidate, readCurrent } from './director-delivery.js';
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

const projectlessExercise = String.raw`
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { managementTools, registerManagement } from './src/director-management.js';
import { readTools } from './src/director-reads.js';
const [task_id, unused, head_sha, number, merge_sha, director_sha, actor, route_id, mode] = process.argv.slice(2);
const response = await fetch('http://127.0.0.1:5221/api/brain/tasks/' + task_id, { redirect:'error', signal:AbortSignal.timeout(3000) });
assert.equal(response.status, 200);
const row = await response.json();
assert.equal(row.id, task_id); assert.equal(row.project_id, null); assert.equal(row.status, 'in_progress');
assert.equal(row.task_type, 'dev'); assert.equal(row.executor_kind, 'headed-session'); assert.equal(row.claimed_by, actor);
assert.equal(row.payload.routing_receipt_id, route_id);
if (mode === 'native') {
  assert.equal(row.result.ship_candidate, undefined);
  assert.equal(row.result.actor, actor);
  assert.equal(row.result.head_sha, head_sha);
  assert.equal(row.result.pr_url, 'https://github.com/perfectuser21/cecelia/pull/' + number);
} else {
  assert.equal(row.result.ship_candidate.head_sha, head_sha);
  assert.equal(row.result.ship_candidate.pr_number, Number(number));
  assert.equal(row.result.ship_candidate.actor, actor);
}
const area = '11111111-1111-4111-8111-111111111111';
const registry = managementTools({ DIRECTOR_MANAGEMENT_READS:'1', DIRECTOR_INTAKE_WRITE:'1',
  DIRECTOR_AREA_ID:area, CECELIA_INTERNAL_TOKEN:'runtime-probe' });
const server = new McpServer({name:'director-projectless-proof', version:'1'});
registerManagement(server, registry);
const client = new Client({name:'director-projectless-proof', version:'1'});
const [caller, receiver] = InMemoryTransport.createLinkedPair();
await server.connect(receiver); await client.connect(caller);
const { tools } = await client.listTools(); await client.close();
const schema = tools.find(tool => tool.name === 'submit_project_goal')?.inputSchema;
assert.ok(schema?.properties?.project_id && schema.properties.request_id && schema.properties.goal);
const reader = readTools({areaId:area, task:async()=>row}).get_task_result;
await assert.rejects(reader.run({project_id:area,task_id}), error =>
  error.issues?.some(issue => issue.path.join('.') === 'project_id') === true);
process.stdout.write(JSON.stringify({projectless:true, schema:true, crossProjectDenied:true}));
`;

async function probeHost({ task, candidate, merge, brain, version, invocation, projectless = false }) {
  const { head_sha, pr_number } = candidate;
  const exerciseScript = projectless ? projectlessExercise : exercise;
  const project = projectless ? 'none' : task.project_id;
  const actor = projectless ? task.claimed_by : 'none';
  const route = projectless ? task.payload.routing_receipt_id : 'none';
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
runuser -u cecelia-director -- env -i /usr/bin/node --input-type=module - ${task.id} ${project} ${head_sha} ${pr_number} ${merge} ${version} ${actor} ${route} ${task.result.ship_candidate ? 'shipping' : 'native'} <<'PROBE'
${exerciseScript}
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
  projectless = false,
} = {}) {
  const brain = env.GIT_SHA;
  const merge = pr.mergeCommit?.oid;
  const candidate = projectless ? projectlessCandidate(task) : task.result?.ship_candidate;
  if (env.ENV_REGION !== 'us' || ![brain, merge, pr.headRefOid].every(value => sha.safeParse(value).success)
    || candidate?.repo !== 'perfectuser21/cecelia' || candidate.task_id !== task.id
    || candidate.pr_url !== pr.url || pr.url !== 'https://github.com/perfectuser21/cecelia/pull/' + candidate.pr_number
    || candidate.head_sha !== pr.headRefOid || !Number.isSafeInteger(candidate.pr_number) || candidate.pr_number < 1
    || !z.uuid().safeParse(task.id).success
    || (projectless ? !(task.project_id === null && task.status === 'in_progress' && task.task_type === 'dev'
      && task.executor_kind === 'headed-session' && /^[a-zA-Z0-9_.-]{1,80}$/.test(task.claimed_by ?? '')
      && z.uuid().safeParse(task.payload?.routing_receipt_id).success) : !z.uuid().safeParse(task.project_id).success)) refuse('DIRECTOR_REQUEST_MISMATCH');
  const deployment = await release().catch(() => refuse('DIRECTOR_RELEASE_UNVERIFIED'));
  const receipt = deployment?.settlement;
  if (deployment?.settled !== true || !canReadDeploymentSettlement(deployment.status) || deployment.git_sha !== brain
    || receipt?.git_sha !== brain || receipt.outcome !== 'success' || receipt.business_readback?.status !== 'passed'
    || !z.uuid().safeParse(receipt.deployment_id).success
    || !(Date.parse(receipt.confirmed_at) >= Date.parse(pr.mergedAt) && Date.parse(receipt.confirmed_at) <= Date.now())) {
    refuse('DIRECTOR_RELEASE_UNVERIFIED');
  }
  try {
    const { version, invocation } = await observe();
    sha.parse(version);
    z.string().regex(/^[a-f0-9]{32}$/).parse(invocation);
    if (changed(version, brain, env.REPO_ROOT)) refuse('DIRECTOR_RUNTIME_UNVERIFIED');
    const checks = await probe({ task, candidate, merge, brain, version, invocation, projectless });
    if (projectless ? !(checks.projectless === true && checks.schema === true && checks.crossProjectDenied === true)
      : (checks.reversible !== 4 || checks.protected !== 2 || checks.automationDenied !== true)) refuse('DIRECTOR_RUNTIME_UNVERIFIED');
    return {
      director_sha: version, brain_sha: brain, deployment_id: receipt.deployment_id,
      confirmed_at: receipt.confirmed_at, invocation, checks, checked_at: new Date().toISOString(),
      ...(projectless ? { task_id:task.id, route_id:task.payload.routing_receipt_id, actor:task.claimed_by,
        head_sha:candidate.head_sha, pr_number:candidate.pr_number, merge_sha:merge } : {}),
    };
  } catch {
    refuse('DIRECTOR_RUNTIME_UNVERIFIED');
  }
}

export function verifyProjectlessDirectorRuntime(task, pr, options = {}) {
  return verifyDirectorRuntime(task, pr, { ...options, projectless: true });
}
