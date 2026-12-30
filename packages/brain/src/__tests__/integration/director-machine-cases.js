import { directorCompletion, verifyDirectorDelivery } from '../../lib/director-delivery.js';
import * as github from '../../lib/task-completion-pr.js';
import * as reader from '../../lib/director-machine-read.js';
import { readPrivateResult } from '../../../../mcp-readonly/src/director-management.js';
import { decision } from './direct-coding-fixture.js';
import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { machineAuthority } from '../../lib/director-machine-authority.js';
import { createIntakeRepositoryFixture } from '../fixtures/task-intake-db.js';

export const decisions = [
  {
    id: '0eaa0f22-0366-44ce-a988-bec854665175',
    author: 'user',
    topic: 'Cecelia Director 单用户持续授权与后台验收',
    decision: '用户批准开始实现一次授权后自动续期、授权范围内后台独立验收，保留项目权限、撤销和真实回执。不得代签用户读取或扩展其他项目权限。',
    reason: '当前会话过期会使已合并的编程任务阻塞并反复要求用户验证。',
  },
  {
    id: '1e2175fc-4053-41f3-8b94-eb942a8a163d',
    author: 'codex',
    ...decision,
  },
];

const area_id = 'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358';
const project_id = 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
const repo = 'perfectuser21/cecelia';
const grant = { area_id, project_id, workflows: [], coding: { map_node: 'F1' }, expires_at: '2099-01-01T00:00:00Z' };

export async function verifyMachineAuthority(fixture) {
  const { pool, env } = fixture;
  const repository = createIntakeRepositoryFixture();
  try {
    await fixture.map(repository.head, fixture.capabilities, 'cecelia', 'cecelia', repo);
    await pool.query("UPDATE map_scope_repositories SET adapter_config=$1 WHERE repo='cecelia'",
      [{ path: repository.path, aliases: [repo] }]);
    await pool.query("INSERT INTO areas(id,name) VALUES($1,'隔离部门')", [area_id]);
    await pool.query("INSERT INTO projects(id,name,area_id) VALUES($1,'隔离项目',$2)", [project_id, area_id]);
    await pool.query('ALTER TABLE decisions ADD COLUMN IF NOT EXISTS made_by text, ADD COLUMN IF NOT EXISTS author text');
    const configure = overrides => { env.DIRECTOR_PROJECT_ROUTES = JSON.stringify([{ ...grant, ...overrides }]); };
    configure();
    const send = async (title, extra = {}) => (await fixture.request('/workflow-foundation/director/requests', {
      kind: 'coding', area_id, project_id, request_id: randomUUID(), title, goal: '隔离验证', ...extra,
    })).body;
    const create = async title => {
      const response = await send(title);
      expect(response).toMatchObject({ outcome: 'queued' });
      const { task_id } = response;
      const actor = 'brain-tick-7', current_run_id = randomUUID();
      const ship_candidate = { schema_version: 1, stage: 'candidate', task_id, repo, actor, current_run_id,
        head_sha: 'a'.repeat(40), pr_number: 1, pr_url: 'https://github.com/' + repo + '/pull/1',
        pr_state: 'OPEN', merged: false };
      const row = (await pool.query(`UPDATE tasks SET status='in_progress',claimed_at=NOW(),claimed_by=$2,executor_kind='external-worker',
        payload=payload || $3::jsonb,result=$4 WHERE id=$1 RETURNING *`, [task_id, actor, { current_run_id }, { ship_candidate }])).rows[0];
      const coding_launch = { schema_version: 'fleet-coding-start/v1', status: 'accepted', task_id,
        run_id: current_run_id, repo, branch: row.payload.branch, machine_id: 'us-mac-m4', account_id: 'team6' };
      await pool.query("INSERT INTO task_runs(task_id,run_id,status,context) VALUES($1,$2,'running',$3)",
        [task_id, current_run_id, { coding_launch }]);
      return row;
    };
    const {verifyModelPriority}=await import('./director-model-cases.js');
    await verifyModelPriority(pool,env,send);
    const verify = task => machineAuthority(pool, task, env);
    const old = await create('未获授权的历史任务');
    for (const { id, author, topic, decision, reason } of decisions) {
      await pool.query(`INSERT INTO decisions(id,author,made_by,topic,decision,reason,status)
        VALUES($1,$2,'user',$3,$4,$5,'active')`, [id, author, topic, decision, reason]);
    }
    const task = await create('新建 F1 串行任务');
    expect(task.payload.director_coding_scope.status).toBe('serial');
    expect(task.payload.director_machine).toBeUndefined();
    const frozen = await verify(task);
    expect(frozen).toMatchObject({ decision_id: decisions[0].id, task_id: task.id, project_id, map_node: 'F1' });
    expect(await verify(old)).toBeNull();
    expect(await send('伪造验收', { director_machine: frozen })).toMatchObject({ error: 'director_input_invalid' });
    const forge = async (row, patch) => (await pool.query('UPDATE tasks SET payload=$2 WHERE id=$1 RETURNING *',
      [row.id, { ...row.payload, ...patch }])).rows[0];
    expect(await verify(await forge(old, { director_machine: frozen, routing_receipt_id: task.payload.routing_receipt_id }))).toBeNull();
    for (const title of [
      '须原工作区读取', '由原会话处理', '要求真人读取', '必须由我确认', '必须我看过',
      '只允许主理人亲自签收', '要求人工复核', '必须由用户查看结果后再结单',
      '禁止机器验收', '必须人工签收，禁止自动验收', '只能由发起会话本人核验', 'human review required',
    ]) expect(await verify(await create(title)), title).toBeNull();
    for (const patch of [{ director_read_policy: 'original_workspace' }, { director_read_policy: 'other' },
      { director_coding_scope: { status: 'frozen' } }, { current_run_id: randomUUID() },
      { branch: 'cp-forged' }, { director_request_hash: 'a'.repeat(64) }]) {
      expect(await verify(await forge(task, patch))).toBeNull();
    }
    await forge(task, {});
    await pool.query("UPDATE tasks SET description='目标漂移' WHERE id=$1", [task.id]);
    expect(await verify({ ...task, description: '目标漂移' })).toBeNull();
    await pool.query('UPDATE tasks SET description=$2 WHERE id=$1', [task.id, task.description]);
    for (const patch of [{ project_id: randomUUID() }, { coding: { map_node: 'F2' } },
      { expires_at: '2020-01-01T00:00:00Z' }, { expires_at: '2080-01-01T00:00:00Z' }]) {
      configure(patch);
      expect(await verify(task)).toBeNull();
    }
    configure();
    await pool.query("UPDATE projects SET status='paused' WHERE id=$1", [project_id]);
    expect(await verify(task)).toBeNull();
    await pool.query("UPDATE projects SET status='active' WHERE id=$1", [project_id]);
    for (const { id, decision } of decisions) {
      await pool.query("UPDATE decisions SET status='revoked' WHERE id=$1", [id]);
      expect(await verify(task)).toBeNull();
      await pool.query("UPDATE decisions SET status='active',decision='审批漂移' WHERE id=$1", [id]);
      expect(await verify(task)).toBeNull();
      await pool.query('UPDATE decisions SET decision=$2 WHERE id=$1', [id, decision]);
    }
    expect(await verify(task)).toEqual(frozen);
    await exerciseDelivery(pool, task, env);
    await pool.query("UPDATE task_runs SET context='{}' WHERE task_id=$1", [task.id]);
    expect(await verify(task)).toBeNull();
  } finally {
    repository.close();
  }
}

export async function exerciseDelivery(db, task, env) {
  const { id: task_id, result: { ship_candidate: c } } = task;
  const version = 'c'.repeat(40);
  const pr = { state: 'MERGED', headRefName: task.payload.branch, baseRefName: 'main', isCrossRepository: false,
    url: c.pr_url, headRefOid: c.head_sha, mergeCommit: { oid: version }, mergedAt: '2025-01-01T00:00:00Z' };
  const patch = {
    ship_terminal: { schema_version: 1, task_id, actor: c.actor, repo, pr_number: c.pr_number, pr_url: c.pr_url,
      head_sha: c.head_sha, pr_state: 'MERGED', merge_sha: version, pending_criteria: [] },
    handoff: { schema_version: 1, task_id, verdict: 'PASS', artifacts: { pr_urls: [c.pr_url] } },
  };
  const observe = async () => ({ version, invocation: 'e'.repeat(32), events: [] });
  const verify = (row, merge, options) => verifyDirectorDelivery(row, merge, { ...options, changes: async () => true, observe });
  const complete = () => directorCompletion(task, pr, patch, verify, { db });
  const events = () => db.query("SELECT payload FROM task_events WHERE event_type='director_machine_consumed' AND task_id=$1", [task_id]);
  const read = reader.readMachineResult;
  vi.spyOn(github, 'readCompletionPr').mockResolvedValue(pr);
  let revoke = true;
  vi.spyOn(reader, 'readMachineResult').mockImplementation((row, merge, runtime) =>
    read(row, merge, runtime, { uid: process.getuid() || 1001, env: { ENV_REGION: 'us', GIT_SHA: version },
      changed: () => false, call: async (_, payload) => {
        const result = await readPrivateResult(payload, { DIRECTOR_MANAGEMENT_READS: '1', DIRECTOR_AREA_ID: area_id });
        if (revoke) vi.stubEnv('DIRECTOR_INTAKE_WRITE', '0');
        return result;
      } }));
  try {
    vi.stubEnv('DIRECTOR_PROJECT_ROUTES', env.DIRECTOR_PROJECT_ROUTES);
    vi.stubEnv('DIRECTOR_INTAKE_WRITE', '1');
    await expect(complete()).rejects.toMatchObject({ code: 'DIRECTOR_MACHINE_REVOKED' });
    expect((await events()).rows).toEqual([]);
    revoke = false;
    vi.stubEnv('DIRECTOR_INTAKE_WRITE', '1');
    const result = await complete();
    expect(result).toMatchObject({ ...patch, director_delivery: { mode: 'machine_consumer', user_read: false,
      task_id, project_id, decision_id: decisions[0].id, result_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect((await events()).rows).toEqual([{ payload: result.director_delivery }]);
  } finally {
    vi.unstubAllEnvs();
  }
}
