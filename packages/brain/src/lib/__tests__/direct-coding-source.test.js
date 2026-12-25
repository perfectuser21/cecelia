import { expect, it } from 'vitest';
import { lockBlockedMerge } from '../blocked-merge-authority.js';
import grants from '../blocked-merge-grants.json';
import { decision, route } from '../../__tests__/integration/direct-coding-fixture.js';

const grant = grants['507868e0-5757-4330-9b48-50fdede319a5'];
function scenario() {
  const { direct } = grant;
  const routes = [route(grant), route(grant, true)];
  const [task, authority] = routes.map(row => ({
    id: row.task_id, project_id: direct.project_id, area_id: null, parent_task_id: null, trigger_source: 'manual',
    payload: {
      routing_receipt_id: row.id, repo: row.repo, branch: row.evidence.branch, base_sha: row.evidence.base_sha,
      work_kind: row.work_kind, headed_manual: 'true', orchestrator: row.orchestrator, requested_task_type: 'dev',
    },
    result: { coding_pathway_selection: { actor: 'interactive-dev-skill' } },
  }));
  task.result.ship_candidate = { task_id: task.id, branch: task.payload.branch, repo: 'perfectuser21/cecelia',
    actor: 'interactive-dev-skill', head_sha: direct.head_sha, pr_number: direct.pr_number };
  task.result.ship_terminal = { ...task.result.ship_candidate, merge_sha: direct.merge_sha };
  const approval = { ...decision };
  const holds = {};
  const db = { async query(sql, params) {
    if (sql.includes('pg_try_advisory')) return { rows: [{ acquired: true }] };
    if (sql.includes('FROM tasks')) return { rows: [params[0] === task.id ? task : authority] };
    if (sql.includes('FROM task_leases')) return { rowCount: 1 };
    if (sql.includes('FROM task_runs')) return { rows: [holds] };
    if (sql.includes('FROM task_events')) {
      return { rows: [{ digest: params[0] === task.id ? grant.owner_sha256 : grant.authority_owner_sha256 }] };
    }
    if (sql.includes('FROM work_routing_receipts')) return { rows: routes.filter(r => r.task_id === params[0]) };
    if (sql.includes('FROM decisions')) return { rows: [approval] };
    throw Error(sql);
  } };
  return { db, task, authority, routes, approval, holds };
}

it('核验原任务和授权任务的独立来源', async () => {
  const { db, task } = scenario();
  await expect(lockBlockedMerge(db, grant)).resolves.toEqual(task);
});

it.each([
  ['历史路由丢失', s => s.routes.shift()],
  ['授权路由丢失', s => s.routes.pop()],
  ['出现接班路由', s => s.routes.push({ ...s.routes[0], anchor_generation: 2 })],
  ['原始来源为 Director', s => { s.routes[0].source_id = 'director:request'; }],
  ['路由来自代理', s => { s.routes[0].pipeline = 'agent_development'; }],
  ['分支被替换', s => { s.routes[0].evidence.branch = 'cp-other'; }],
  ['任务跨项目', s => { s.task.project_id = null; }],
  ['授权跨项目', s => { s.authority.project_id = null; }],
  ['Director 请求', s => { s.task.payload.director_request = true; }],
  ['含请求标记但自报非 Director', s => { s.task.payload.director_request = false; }],
  ['原工作区读取策略', s => { s.task.payload.director_read_policy = 'original_workspace'; }],
  ['缺少原执行者', s => { delete s.task.result.coding_pathway_selection.actor; }],
  ['候选被替换', s => { s.task.result.ship_candidate.head_sha = 'a'.repeat(40); }],
  ['合并不符', s => { s.task.result.ship_terminal.merge_sha = 'a'.repeat(40); }],
  ['决策已变', s => { s.approval.decision = '仅限原工作区读取'; }],
])('拒绝来源冲突或凭据不足的任务：%s', async (_, change) => {
  const s = scenario();
  change(s);
  await expect(lockBlockedMerge(s.db, grant)).rejects.toMatchObject({ code: 'VERIFIED_MERGE_SOURCE_INVALID' });
});
