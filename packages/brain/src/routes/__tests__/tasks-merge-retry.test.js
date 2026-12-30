import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { currentRelease } from '../../lib/poteto-playbooks.js';
import pool from '../../db.js';
import { registerTaskPatchRoute } from '../task-task-patch.js';
import { registerTaskStatusRoutes } from '../tasks-status.js';

const fx = vi.hoisted(() => ({ query: vi.fn(), relay: vi.fn() }));
// 提交后唤醒的调度循环不应消费下一次 HTTP 请求的数据库响应。
vi.mock('../../tick-loop.js', () => ({ runTickSafe: vi.fn(async () => ({})) }));
vi.mock('../../db.js', async () => ({ default: (await import('./helpers/task-mutation-pool.js')).taskMutationFixturePool(fx.query) }));
vi.mock('../../event-bus.js', () => ({ emit: vi.fn() }));
vi.mock('../../lib/task-terminal.js', async original => ({ ...await original(), afterTerminalTransition: fx.relay }));

const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const repo = 'perfectuser21/cecelia', head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40);
const url = 'https://github.com/' + repo + '/pull/42';
const identity = { schema_version:1, task_id:id, actor:'owner', repo, pr_number:42, pr_url:url, head_sha:head };
const terminal = { ...identity, pr_state:'MERGED', merge_sha:merge, pending_criteria:[] };
const digest = 'd'.repeat(64);
const app = express();
app.use(express.json());
registerTaskStatusRoutes(app);
registerTaskPatchRoute(app, {pool, terminalStatuses:['completed']});
const complete = () => request(app).patch('/tasks/'+id).send({status:'completed', result:{ship_terminal:terminal}});

let directory, task, writes;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(),'merge-readback-'));
  vi.stubEnv('REPO_ROOT', directory);
  vi.stubEnv('HANDOFF_DOCS_DIR',directory);
  vi.stubEnv('PATH', directory+':'+process.env.PATH);
  writeFileSync(join(directory,'gh'), `#!/bin/sh
case "$1 $2" in
  "pr view") test -n "$TEST_PR" || exit 1; echo "$TEST_PR";;
  "pr checks") echo "$TEST_CHECKS"; exit "$TEST_EXIT";;
  "api repos/${repo}/commits/${merge}?per_page=100") echo '{"sha":"${merge}","files":["packages/brain/src/routes/tasks-status.js"]}';;
  "api repos/${repo}/compare/${merge}...main") echo '{"ancestor":"${merge}","status":"ahead"}';;
  "api repos/${repo}/commits/${merge}") echo "{\\"base\\":\\"$TEST_BASE\\"}";;
  *) exit 1;;
esac
`, { mode:0o700 });
  vi.stubEnv('TEST_PR', JSON.stringify({url, state:'MERGED', mergedAt:'2026-12-20T00:00:00Z', headRefOid:head,
    baseRefName:'main', headRefName:'cp-test', isCrossRepository:false, mergeCommit:{oid:merge}}));
  vi.stubEnv('TEST_CHECKS', '[{"name":"ci","bucket":"pass"}]');
  vi.stubEnv('TEST_EXIT','0');
  vi.stubEnv('TEST_BASE',base);
  task = { id, task_type:'dev', status:'in_progress', executor_kind:'headed-session', claimed_by:identity.actor,
    payload:{ repo:'cecelia', branch:'cp-test', base_sha:base, work_kind:'coding_mutation' },
    result:{
      coding_pathway_selection:{ actor:identity.actor, playbook:'bug-fix', source_revision:currentRelease.revision,
        intent:'验证交付', acceptance:['实测'] },
      ship_candidate:{ ...identity, stage:'candidate', pr_state:'OPEN', merged:false, dod_evidence:{实测:digest},
        evidence:[{ path:'/tmp/report', command:'node --test', result:'PASS', sha256:digest, verifier:'qa', head_sha:head }] },
    } };
  writes = [];
  fx.relay.mockClear();
  fx.query.mockClear();
  fx.query.mockImplementation(async (sql, params) => {
    if (sql.trim().startsWith('UPDATE tasks')) {
      writes.push(sql.includes("status = 'blocked'") ? params[1] : params[0]);
      return { rows:[{id,status:params[0]}] };
    }
    return {rows:[task]};
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory,{recursive:true,force:true});
});

it.each([
  ['读取 PR 失败', '', '0'],
  ['PR 响应残缺', '{}', '0'],
  ['必需检查读取失败', null, '1'],
])('%s 后原负责人可在同一原单复核，失败请求不写入或交接', async (_, pr, exit) => {
  const saved = process.env.TEST_PR;
  if (pr !== null) process.env.TEST_PR = pr;
  process.env.TEST_EXIT = exit;
  const response = await complete();
  expect(response.status).toBe(503);
  expect(response.body).toMatchObject({code:'PR_MERGE_UNVERIFIED',reason:'pr_upstream_unavailable',retryable:true});
  expect(writes).toEqual([]);
  expect(fx.relay).not.toHaveBeenCalled();
  process.env.TEST_PR = saved;
  process.env.TEST_EXIT = '0';
  const retry = await complete();
  expect(retry.status, JSON.stringify(retry.body)).toBe(200);
  expect(retry.body).toMatchObject({success:true, status:'completed'});
  expect(writes).toEqual(['completed']);
  expect(fx.relay).toHaveBeenCalledOnce();
});

it.each(['独立证据待补','必需检查未通过','必需检查运行中'])('%s 时保持原执行权，禁止提前结单', async problem => {
  if (problem === '独立证据待补') task.result.ship_candidate.dod_evidence = {};
  else {
    const pending = problem === '必需检查运行中';
    process.env.TEST_CHECKS = JSON.stringify([{name:'ci',bucket:pending?'pending':'fail'}]);
    process.env.TEST_EXIT = pending?'8':'1';
  }
  const response = await complete();
  expect(response.status).toBe(422);
  expect(response.body.reason).toBe('pr_evidence_pending');
  expect(writes).toEqual([]);
});

it.each(['候选','基线'])('%s 不符时持锁记录真实冲突', async field => {
  if (field === '基线') process.env.TEST_BASE = head;
  else process.env.TEST_PR = JSON.stringify({...JSON.parse(process.env.TEST_PR),headRefOid:base});
  const response = await complete();
  expect(response.status).toBe(422);
  expect(response.body.reason).toBe('pr_identity_mismatch');
  expect(writes).toEqual(['pr_identity_mismatch']);
});

it.each(['OPEN','CLOSED'])('真实 %s 状态仍记录未合并', async state => {
  process.env.TEST_PR = JSON.stringify({...JSON.parse(process.env.TEST_PR), state, mergedAt:null, mergeCommit:null});
  const response = await complete();
  expect(response.status).toBe(422);
  expect(response.body).toMatchObject({code:'PR_NOT_MERGED', reason:'pr_not_merged'});
  expect(writes).toEqual(['pr_not_merged']);
});

it.each([
  [{}, 'pr_evidence_pending', []],
  [{head_sha:base}, 'pr_identity_mismatch', ['pr_identity_mismatch']],
  [{merge_sha:base}, 'pr_identity_mismatch', ['pr_identity_mismatch']],
])('待验收终态须先核实身份 %j', async (patch, reason, expectedWrites) => {
  const ship_terminal = {...terminal, pending_criteria:['实测'], ...patch};
  const response = await request(app).patch('/tasks/'+id).send({status:'completed',result:{ship_terminal}});
  expect(response.status).toBe(422);
  expect(response.body.reason).toBe(reason);
  expect(writes).toEqual(expectedWrites);
});

it.each([undefined, null, '', {length:0}])('终态待验项字段缺失或不是数组 %s 时须补证', async pending_criteria => {
  const ship_terminal = {...terminal, pending_criteria};
  const response = await request(app).patch('/tasks/'+id).send({status:'completed', result:{ship_terminal}});
  expect(response.status).toBe(422);
  expect(response.body).toMatchObject({code:'PR_MERGE_UNVERIFIED', reason:'pr_evidence_pending'});
  expect(writes).toEqual([]);
  expect(fx.relay).not.toHaveBeenCalled();
});

it('缓存的外仓合并日期不能替代原生候选 HEAD', async () => {
  task.payload = {};
  task.pr_url = 'https://github.com/example/archive/pull/1';
  task.pr_merged_at = '2026-11-15T02:15:00Z';
  task.result.ship_candidate = { dod_evidence: {} };
  const response = await request(app).patch('/tasks/'+id).send({status:'completed'});
  expect(response.status).toBe(422);
  expect(writes).not.toContain('completed');
});


function nativeTask() {
  Object.assign(task.payload, { headed_manual:'true', routing_receipt_id:id });
  task.result = { actor:identity.actor, pr_url:url, head_sha:head, facts:['业务回读成功'],
    evidence:[{base_sha:base, head_sha:head, path:'/tmp/report', command:'npm test', verifier:'qa', result:'PASS'},
      {base_sha:base, head_sha:head, path:'/tmp/readback', command:'核验交付结果', verifier:identity.actor, result:'PASS'}] };
}

it.each(['/tasks/', '/'])('%s 原生交接及历史与完成一起落库，接棒钩子缺席仍可追溯', async prefix => {
  nativeTask();
  const response = await request(app).patch(prefix+id).set('x-session-id','origin').send({status:'completed'});
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const updates = fx.query.mock.calls.filter(([sql]) => sql.trim().startsWith('UPDATE tasks'));
  expect(updates).toHaveLength(1);
  const [, params] = updates[0];
  const saved = params.filter(value => typeof value === 'string' && value.startsWith('{'))
    .map(value => JSON.parse(value)).find(value => value.handoff);
  expect(saved).toBeDefined();
  expect(saved.handoff).toMatchObject({synthesized:true, session_id:'origin', done:task.result.facts,
    artifacts:{pr_urls:[url], docs:['/tmp/report','/tmp/readback']}, next_steps:[]});
  expect(saved.handoff_log).toMatchObject([{task_id:id, data_sources:['GET /api/brain/tasks/'+id]}]);
  expect(readdirSync(directory).filter(file => file.endsWith('.md'))).toHaveLength(1);
  expect(fx.relay).toHaveBeenCalledOnce();
});

it.each(['/tasks/', '/'])('%s 完成请求不能同时替换普通开发交付证据', async prefix => {
  nativeTask();
  const response = await request(app).patch(prefix+id).send({status:'completed', result:{evidence:[]}});
  expect(response.status).toBe(422);
  expect(writes).toEqual([]);
  expect(fx.relay).not.toHaveBeenCalled();
});

it('字段 PATCH 的原生交付完成时，与状态入口一样释放原持有人及认领时间', async () => {
  nativeTask();
  const response = await request(app).patch('/'+id).send({status:'completed'});
  expect(response.status).toBe(200);
  const [update] = fx.query.mock.calls.find(([sql]) => sql.trim().startsWith('UPDATE tasks'));
  expect(update).toMatch(/claimed_by\s*=\s*NULL/i);
  expect(update).toMatch(/claimed_at\s*=\s*NULL/i);
});

it.each(['/tasks/', '/'])('%s 终态写入失败时没有交接副本或后续派发', async prefix => {
  nativeTask();
  const query = fx.query.getMockImplementation();
  fx.query.mockImplementation(async (sql, params) => {
    if (sql.trim().startsWith('UPDATE tasks')) throw Error('模拟事务回滚');
    return query(sql, params);
  });
  const response = await request(app).patch(prefix+id).send({status:'completed'});
  expect(response.status).toBe(500);
  expect(readdirSync(directory).filter(file => file.endsWith('.md'))).toEqual([]);
  expect(fx.relay).not.toHaveBeenCalled();
});

it.each(['/tasks/', '/'])('%s 原单已明确失败时先续修，避免因上游不可读误转阻塞', async prefix => {
  nativeTask();
  task.result.verdict = 'FAIL';
  vi.stubEnv('TEST_PR','');
  const response = await request(app).patch(prefix+id).send({status:'completed'});
  expect(response.body.code).toBe('NATIVE_DELIVERY_INCOMPLETE');
  expect(writes).toEqual([]);
  expect(fx.relay).not.toHaveBeenCalled();
});

it.each(['/tasks/', '/'])('%s 缺读回和未决时不结单，补齐同版证据后原单复验', async prefix => {
  nativeTask();
  const readback = task.result.evidence.pop();
  const submit = result => request(app).patch(prefix+id).send({status:'completed', result});
  const missing = await submit();
  expect(missing.status).toBe(422);
  expect(missing.body.code).toBe('NATIVE_DELIVERY_INCOMPLETE');
  task.result.evidence.push({...readback,result:'PENDING'});
  expect((await submit()).status).toBe(422);
  task.result.evidence[1] = readback;
  expect((await submit({handoff:{verdict:'PENDING'}})).status).toBe(422);
  expect(writes).toEqual([]);
  expect(fx.relay).not.toHaveBeenCalled();
  expect((await submit()).status).toBe(200);
  expect(fx.relay).toHaveBeenCalledOnce();
});

it.each(['/tasks/', '/'])('%s 独验未决时保留当前执行权，不因开放 PR 把原单转为阻塞', async prefix => {
  nativeTask();
  task.result.evidence[0].result = 'PENDING';
  vi.stubEnv('TEST_PR', JSON.stringify({...JSON.parse(process.env.TEST_PR), state:'OPEN', mergedAt:null, mergeCommit:null}));
  const response = await request(app).patch(prefix+id).send({status:'completed'});
  expect(response.status).toBe(422);
  expect(response.body.code).toBe('NATIVE_DELIVERY_EVIDENCE_REQUIRED');
  expect(writes).toEqual([]);
  expect(fx.relay).not.toHaveBeenCalled();
});
