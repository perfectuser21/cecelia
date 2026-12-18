/**
 * task-terminal — 任务终态写入唯一收口（链 bf5088a3 第 2 棒）
 *  1. buildTerminalUpdate：status 字面量在 SET 首位；终态统一清 claimed；completed 类 completed_at COALESCE；
 *     白名单列 / jsonb 合并 / dropPayloadKeys / CAS onlyIfStatus / 额外 WHERE 参数重编号 / id::text
 *  2. 非终态 / 非法列 / 无定位条件 → throw
 *  3. finalizeTask：写完对 completed / completed_no_pr 调接棒；failed 不接棒；relay:false 不接棒；多行各接一次
 *  4. afterTerminalTransition：completed_no_pr 也接棒；接棒抛错吞成 warn 不冒泡
 */
import { describe, it, expect, vi } from 'vitest';
import { buildTerminalUpdate, finalizeTask, afterTerminalTransition, isRelayTerminalStatus, applyDecisionTaskTransition } from '../task-terminal.js';

const ID = '44444444-4444-4444-8444-444444444444';

describe('buildTerminalUpdate', () => {
  it.each(['completed', 'completed_no_pr'])('自动结单 %s 在同一次 UPDATE 绑定原有 Poteto 验收凭证', status => {
    const { sql } = buildTerminalUpdate(ID, status);
    const where = sql.slice(sql.indexOf(' WHERE '));
    expect(where).toContain("payload->>'work_kind' IS DISTINCT FROM 'coding_mutation'");
    expect(where).toContain("result->'coding_pathway_selection'");
    expect(where).toContain("result->'coding_pathway_verification'");
    expect(where).toContain("verification->>'task_id' = tasks.id::text");
  });

  it('失败和归档可收口并保留失败证据', () => {
    for (const status of ['failed', 'archived']) {
      expect(buildTerminalUpdate(ID, status).sql).not.toContain('coding_pathway_selection');
    }
  });

  it('completed：status 字面量领头、清 claimed、completed_at COALESCE、updated_at NOW、RETURNING id', () => {
    const { sql, params } = buildTerminalUpdate(ID, 'completed');
    expect(sql).toMatch(/^UPDATE tasks SET status = 'completed'/);
    expect(sql).toContain('claimed_by = NULL');
    expect(sql).toContain('claimed_at = NULL');
    expect(sql).toContain('completed_at = COALESCE(completed_at, NOW())');
    expect(sql).toContain('updated_at = NOW()');
    expect(sql).toMatch(/WHERE id = \$1 AND [\s\S]*commander-v2[\s\S]*RETURNING id, status/);
    expect(params).toEqual([ID]);
  });

  it('failed 默认不动 completed_at；set.completed_at="now" 才写', () => {
    expect(buildTerminalUpdate(ID, 'failed').sql).not.toContain('completed_at');
    expect(buildTerminalUpdate(ID, 'failed', { set: { completed_at: 'now' } }).sql).toContain('completed_at = NOW()');
  });

  it('白名单列 / setIfNull / jsonb 合并 / dropPayloadKeys / onlyIfStatus / 额外 WHERE 重编号', () => {
    const { sql, params } = buildTerminalUpdate(ID, 'completed', {
      set: { error_message: 'boom', pr_status: 'merged', result: { a: 1 } },
      setIfNull: { pr_url: 'https://x/pr/1' },
      mergePayload: { run_status: 'merged' },
      mergeResult: { receipt: { ok: true } },
      dropPayloadKeys: ['current_run_id'],
      onlyIfStatus: ['in_progress', 'queued'],
      where: { sql: 'pr_merged_at IS NULL AND trigger_source = $1', params: ['v4_bridge'] },
      returning: ['goal_id', 'pr_url'],
    });
    // taskId 恒为 $1（与历史站点 [id, ...] 参数形状一致）
    expect(sql).toContain('error_message = $2');
    expect(sql).toContain('pr_status = $3');
    expect(sql).toContain('result = $4::jsonb');
    expect(sql).toContain('pr_url = COALESCE(pr_url, $5)');
    expect(sql).toContain("result = COALESCE(result, '{}'::jsonb) || $6::jsonb");
    expect(sql).toContain("payload = (COALESCE(payload, '{}'::jsonb) || $7::jsonb) - 'current_run_id'");
    // CAS 状态名走字面量（不占位）；额外 where 的 $1 重编号到 SET 参数之后
    expect(sql).toContain("WHERE id = $1 AND status IN ('in_progress', 'queued') AND (pr_merged_at IS NULL AND trigger_source = $8)");
    expect(sql).toMatch(/RETURNING id, status, goal_id, pr_url$/);
    expect(params).toEqual([ID, 'boom', 'merged', JSON.stringify({ a: 1 }), 'https://x/pr/1', JSON.stringify({ receipt: { ok: true } }), JSON.stringify({ run_status: 'merged' }), 'v4_bridge']);
  });

  it('set.result=null → result = NULL；idCast text → id::text；单个 onlyIfStatus/Not 走等号字面量', () => {
    const { sql, params } = buildTerminalUpdate('init-123', 'completed', { set: { result: null }, idCast: 'text', onlyIfStatusNot: 'completed' });
    expect(sql).toContain('result = NULL');
    expect(sql).toContain("WHERE id::text = $1 AND status <> 'completed'");
    expect(params).toEqual(['init-123']);
    expect(buildTerminalUpdate(ID, 'failed', { onlyIfStatus: 'in_progress' }).sql).toContain("WHERE id = $1 AND status = 'in_progress'");
  });

  it('无 taskId 时必须给 where；非终态 / 非白名单列 / 非法 drop 键 / 非法状态名 → throw', () => {
    expect(() => buildTerminalUpdate(null, 'completed')).toThrow(/taskId|where/);
    expect(() => buildTerminalUpdate(ID, 'queued')).toThrow(/终态|terminal/);
    expect(() => buildTerminalUpdate(ID, 'failed', { set: { title: 'x' } })).toThrow(/白名单|column/);
    expect(() => buildTerminalUpdate(ID, 'failed', { dropPayloadKeys: ["x' OR 1=1"] })).toThrow(/dropPayloadKeys/);
    expect(() => buildTerminalUpdate(ID, 'failed', { onlyIfStatus: "x' OR 1=1" })).toThrow(/状态名/);
    const { sql } = buildTerminalUpdate(null, 'completed', { where: { sql: 'id = (SELECT current_task_id FROM initiative_runs WHERE id = $1::uuid)', params: ['r1'] } });
    expect(sql).toContain('WHERE (id = (SELECT current_task_id FROM initiative_runs WHERE id = $1::uuid))');
  });
});

describe('finalizeTask', () => {
  it('completed → 写库后对每一行调接棒（deps 注入），返回 rowCount/task/relay', async () => {
    const db = { query: vi.fn(async () => ({ rowCount: 1, rows: [{ id: ID, status: 'completed' }] })) };
    const relayOnComplete = vi.fn(async () => ({ synthesized: true, tasks: [{ id: 't1' }], decisions: [], skipped: [] }));
    const out = await finalizeTask(db, ID, 'completed', { sessionId: 's1', deps: { relayOnComplete } });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).toMatch(/^UPDATE tasks SET status = 'completed'/);
    expect(relayOnComplete).toHaveBeenCalledWith(db, ID, { sessionId: 's1' });
    expect(out).toMatchObject({ rowCount: 1, task: { id: ID }, relay: { relayed: true, relay: { synthesized: true } } });
  });

  it('completed_no_pr 也接棒；failed 不接棒；relay:false 不接棒；CAS 未命中（0 行）不接棒', async () => {
    const relayOnComplete = vi.fn(async () => ({ tasks: [], decisions: [], skipped: [] }));
    const hit = { query: vi.fn(async () => ({ rowCount: 1, rows: [{ id: ID, status: 'completed_no_pr' }] })) };
    await finalizeTask(hit, ID, 'completed_no_pr', { deps: { relayOnComplete } });
    expect(relayOnComplete).toHaveBeenCalledTimes(1);

    await finalizeTask(hit, ID, 'failed', { deps: { relayOnComplete } });
    expect(relayOnComplete).toHaveBeenCalledTimes(1);

    await finalizeTask(hit, ID, 'completed', { relay: false, deps: { relayOnComplete } });
    expect(relayOnComplete).toHaveBeenCalledTimes(1);

    const miss = { query: vi.fn(async () => ({ rowCount: 0, rows: [] })) };
    const out = await finalizeTask(miss, ID, 'completed', { deps: { relayOnComplete } });
    expect(relayOnComplete).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ rowCount: 0, task: null, relay: null });
  });

  it('多行命中（无 id 的 where）→ 每行各接棒一次；relayDb 优先于写库句柄（事务内写、事务外接棒）', async () => {
    const client = { query: vi.fn(async () => ({ rowCount: 2, rows: [{ id: 'a', status: 'completed' }, { id: 'b', status: 'completed' }] })) };
    const pool = { query: vi.fn() };
    const relayOnComplete = vi.fn(async () => ({ tasks: [], decisions: [], skipped: [] }));
    const out = await finalizeTask(client, null, 'completed', { where: { sql: "payload->>'run_id' = $1", params: ['r'] }, relayDb: pool, deps: { relayOnComplete } });
    expect(relayOnComplete.mock.calls.map((c) => [c[0], c[1]])).toEqual([[pool, 'a'], [pool, 'b']]);
    expect(out.relays).toHaveLength(2);
  });
});

describe('afterTerminalTransition', () => {
  it('completed / completed_no_pr 接棒；failed / archived / 非终态返回 relayed:false', async () => {
    const relayOnComplete = vi.fn(async () => ({ tasks: [], decisions: [], skipped: [] }));
    expect(isRelayTerminalStatus('completed_no_pr')).toBe(true);
    expect((await afterTerminalTransition({}, ID, 'completed_no_pr', { deps: { relayOnComplete } })).relayed).toBe(true);
    expect(await afterTerminalTransition({}, ID, 'failed', { deps: { relayOnComplete } })).toEqual({ relayed: false, reason: 'non_relay_terminal' });
    expect(await afterTerminalTransition({}, ID, 'archived', { deps: { relayOnComplete } })).toEqual({ relayed: false, reason: 'non_relay_terminal' });
    expect(await afterTerminalTransition({}, ID, 'queued', { deps: { relayOnComplete } })).toEqual({ relayed: false, reason: 'not_terminal' });
    expect(relayOnComplete).toHaveBeenCalledTimes(1);
  });

  it('接棒抛错 → 吞成 warn，返回 relayed:false 带 error，不冒泡', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const relayOnComplete = vi.fn(async () => { throw new Error('relay boom'); });
    const out = await afterTerminalTransition({}, ID, 'completed', { deps: { relayOnComplete } });
    expect(out).toEqual({ relayed: false, reason: 'relay_error', error: 'relay boom' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});


describe('applyDecisionTaskTransition', () => {
  it.each([0, 1])('retry逐字保留Commander过滤与实际rowCount结果：%s', async (rowCount) => {
    const db = { query: vi.fn(async () => ({ rowCount })) };
    const result = await applyDecisionTaskTransition(db, { type: 'retry', target_id: ID });
    expect(db.query).toHaveBeenCalledWith(
      "UPDATE tasks SET status = $1 WHERE id = $2 AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2' AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1' AND NOT COALESCE(result ? 'foundation_runner',false)",
      ['queued', ID]
    );
    expect(result).toEqual(rowCount === 0
      ? { success: false, action: 'not_requeued', reason: 'task_missing_or_commander_control_owned' }
      : { success: true, action: 'reset_to_queued' });
  });
  it('skip保原cancelled写入和返回，不引入新终态策略', async () => {
    const db = { query: vi.fn(async () => ({ rowCount: 1 })) };
    await expect(applyDecisionTaskTransition(db, { type: 'skip', target_id: ID }))
      .resolves.toEqual({ success: true, action: 'cancelled' });
    expect(db.query.mock.calls[0][0]).toContain("payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'");
    expect(db.query.mock.calls[0][1]).toEqual(['cancelled',ID]);
  });
  it('未知action零写拒绝', async () => {
    const db = { query: vi.fn() };
    await expect(applyDecisionTaskTransition(db, { type: 'publish', target_id: ID })).rejects.toThrow('Unsupported decision task transition');
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('migrated v2 common Runner terminal proof',()=>{
 it('uses independent task_runs plus matching confirmed observation, never an agent protocol flag',()=>{
  const {sql}=buildTerminalUpdate(ID,'completed');
  expect(sql).toContain("result->'workflow_common_runner'->>'run_id'");
  expect(sql).toContain('EXISTS (SELECT 1 FROM task_runs');
  expect(sql).toContain("cr.context->>'source'='workflow-common-runner'");
  expect(sql).toContain("'{common_runner_observation,evidence,central_readback,recording_status}'='confirmed'");
 });
 it('does not extend migrated proof to archive or failure without a matching terminal run',()=>{
  expect(buildTerminalUpdate(ID,'archived').sql).not.toContain('EXISTS (SELECT 1 FROM task_runs');
  expect(buildTerminalUpdate(ID,'failed').sql).toContain("cr.status IN ('failed','cancelled')");
 });
});

describe('DBOS公共Runner明确未启动的失败收口', () => {
  const runId = 'b116399d-0ac4-4ef5-b7e8-e9a8b6cdcd6d';
  const proof = () => ({runId, workflowId: `common-runner:${runId}`, workflowStatus: 'SUCCESS'});
  it.each(['SUCCESS', 'ERROR', 'CANCELLED'])('只在DBOS终态%s下为同源未启动任务构造失败CAS', workflowStatus => {
    const {sql, params} = buildTerminalUpdate(ID, 'failed', {
      onlyIfStatus: ['in_progress'],
      commonRunnerNoLaunchReconciliation: {...proof(), workflowStatus},
    });
    expect(sql).toContain("status = 'failed'");
    expect(sql).toContain("claimed_by='common-runner'");
    expect(sql).toContain("result->'workflow_common_runner'->>'task_id'=id::text");
    expect(sql).toContain("result->'workflow_common_runner'->>'run_id'=$2");
    expect(sql).toContain("result->'common_runner' IS NULL");
    // 此显式出口不能借原中央确认分支对已有binding或其它run写终态。
    expect(sql).not.toContain('EXISTS (SELECT 1 FROM task_runs');
    expect(params).toEqual([ID, runId]);
  });
  it.each(['completed', 'completed_no_pr', 'archived'])('未启动证明不能授权%s', status => {
    expect(() => buildTerminalUpdate(ID, status, {commonRunnerNoLaunchReconciliation: proof()})).toThrow(/commonRunnerNoLaunchReconciliation/);
  });
  it.each([
    {runId: 'invalid'}, {workflowId: 'common-runner:other'}, {workflowStatus: 'PENDING'},
    {workflowStatus: 'RUNNING'}, {workflowStatus: null}, {workflowId: null},
  ])('无效DBOS证明在发SQL前拒绝：%s', changes => {
    expect(() => buildTerminalUpdate(ID, 'failed', {commonRunnerNoLaunchReconciliation: {...proof(), ...changes}})).toThrow(/commonRunnerNoLaunchReconciliation/);
  });
  it('明确未启动出口必须有唯一taskId，不能用于批量收口', () => {
    expect(() => buildTerminalUpdate(null, 'failed', {where: {sql: 'TRUE'}, commonRunnerNoLaunchReconciliation: proof()})).toThrow(/commonRunnerNoLaunchReconciliation/);
  });
});

it.each(['retry','skip'])('decision %s不得改变foundation原任务',async type=>{
 const db={query:vi.fn(async sql=>({rowCount:sql.includes("IS DISTINCT FROM 'commander-foundation-v1'")&&sql.includes("result ? 'foundation_runner'")?0:1}))};
 const result=await applyDecisionTaskTransition(db,{type,target_id:ID});
 expect(result.success).toBe(false);expect(result.reason).toBe('task_missing_or_commander_control_owned');
});
