import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { verifyRegisteredHeadedCandidate } from '../../lib/managed-github-candidate.js';

const connectionString = process.env.TEST_DB_URL ?? 'postgresql://localhost/cecelia_scratch';
if (new URL(connectionString).pathname !== '/cecelia_scratch') throw Error('requires cecelia_scratch');
const client = new pg.Client({ connectionString });
const taskId = '27c3e49a-0eb2-4670-9018-a48f56896851';
const routeId = '7a2beb55-b1d6-469a-9dd5-f39cec273a0c';
const repo = 'perfectuser21/zenithjoy-skills';
const base = 'a'.repeat(40), head = 'b'.repeat(40), branch = 'cp-skills-entry';
const candidate = { repo, pr: 41, head, url: `https://github.com/${repo}/pull/41` };
const owner = 'headed:skills-owner';
const task = { id: taskId, task_type: 'dev', executor_kind: 'headed-session', claimed_by: owner,
  payload: { repo: 'zenithjoy-skills', routing_receipt_id: routeId, branch, base_sha: base },
  result: { ship_candidate: { actor: owner, task_id: taskId } } };
const verify = () => verifyRegisteredHeadedCandidate(client, task, candidate, base);
beforeAll(async () => {
  await client.connect();
  await client.query(`CREATE TEMP TABLE tasks(id uuid PRIMARY KEY,status text,executor_kind text,claimed_by text,result jsonb,payload jsonb);
    CREATE TEMP TABLE work_routing_receipts(id uuid PRIMARY KEY, task_id uuid, repo text, work_kind text,
      pipeline text, canonical_task_type text, evidence jsonb);
    CREATE TEMP TABLE map_scope_repositories(repo text PRIMARY KEY, adapter_config jsonb)`);
});
beforeEach(async () => {
  await client.query('BEGIN');
  await client.query("INSERT INTO tasks VALUES ($1,'in_progress','headed-session',$2,$3,$4)", [taskId, owner, task.result, task.payload]);
  await client.query("INSERT INTO work_routing_receipts VALUES ($1,$2,$3,'coding_mutation','headed_development','dev',$4)",
    [routeId, taskId, task.payload.repo, { branch, base_sha: base }]);
  await client.query('INSERT INTO map_scope_repositories VALUES ($1,$2)', [task.payload.repo, { source_repo: repo }]);
  vi.stubEnv('GITHUB_TOKEN','fixture-token');
  vi.stubGlobal('fetch', vi.fn(async target => Response.json(String(target).includes('/pulls/') ? {
    number: 41, html_url: candidate.url, state: 'open', draft: false, merged: false,
    head: { ref: branch, sha: head, repo: { full_name: repo } },
    base: { ref: 'main', sha: base, repo: { full_name: repo, default_branch: 'main' } },
  } : { ref: 'refs/heads/main', object: { type: 'commit', sha: base } })));
});
afterEach(async () => { await client.query('ROLLBACK'); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => client.end());

it('读取已登记有头任务的原路由', async () => expect(await verify()).toBe(true));
it.each([
  ['仓库来源变更', "UPDATE map_scope_repositories SET adapter_config='{}'"],
  ['仅有逻辑投影', "UPDATE map_scope_repositories SET repo='other-scope'"],
  ['路由移交给其他任务', "UPDATE work_routing_receipts SET task_id=gen_random_uuid()"],
  ['路由指向不同分支', "UPDATE work_routing_receipts SET evidence=evidence||'{\"branch\":\"cp-other\"}'"],
  ['原任务交给其他负责人', "UPDATE tasks SET claimed_by='headed:other'"],
  ['已结单', "UPDATE tasks SET status='completed'"],
  ['原候选已变化', "UPDATE tasks SET result='{}'"],
])('数据库拒绝%s', async (_reason, mutation) => {
  await client.query(mutation);
  expect(await verify()).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
