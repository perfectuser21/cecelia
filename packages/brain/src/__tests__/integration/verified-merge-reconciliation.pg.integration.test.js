import { independentFixture, previousExecution } from './independent-proof-fixture.js';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { createCodingMergeGateRouter } from '../../routes/coding-merge-gate.js';
import { verifyCodingDelivery } from '../../lib/coding-delivery-readback.js';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { reconcileVerifiedMerge } from '../../lib/verified-merge-reconciliation.js';
import { codingReceipt, frozenShippingTask } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

const HEAD = 'adf3a085d949ef50b4802aaefec3355bda7bcc28';
const MERGE = 'a6cf608d4af99354004835acb27c569c2cff8c15';
let db;

function scratchClient() {
  const database = process.env.DB_NAME || 'cecelia_scratch';
  if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) {
    throw new Error('verified merge reconciliation only accepts scratch or CI test PostgreSQL');
  }
  return new pg.Client({
    database,
    host: process.env.DB_HOST || '/tmp',
    user: process.env.DB_USER || process.env.USER,
    port: Number(process.env.DB_PORT || 5432),
    password: process.env.DB_PASSWORD || '',
  });
}

beforeAll(async () => {
  db = scratchClient();
  await db.connect();
  await db.query(`CREATE TEMP TABLE tasks (
    id uuid PRIMARY KEY, project_id uuid, task_type text, executor_kind text, description text, status text, updated_at timestamptz, completed_at timestamptz,
    claimed_by text, claimed_at timestamptz, payload jsonb, result jsonb, pr_url text,
    pr_status text, pr_merged_at timestamptz, blocked_reason text, blocked_detail jsonb, blocked_at timestamptz,
    reviewed_by text, review_status text DEFAULT 'pending', blocked_until timestamptz
  )`);
  await db.query(`CREATE TEMP TABLE task_runs (
    task_id uuid, run_id uuid, status text, result jsonb, context jsonb, ended_at timestamptz
  )`);
  await db.query(`CREATE TEMP TABLE task_events (
    task_id uuid, event_type text, payload jsonb, created_at timestamptz
  )`);
});

afterAll(async () => { if (db) await db.end(); });

it('atomically completes once and replays without duplicating the audit event', async () => {
  const id = randomUUID();
  const result = codingReceipt(id);
  Object.assign(result.coding_pathway_verification, {
    pr_url: 'https://github.com/perfectuser21/cecelia/pull/7106',
    head_sha: HEAD,
  });
  const payload = {
    base_repo: 'perfectuser21/cecelia',
    base_sha: 'c5a5beb0de228f8bb7cc37c836acd7300a066a02',
    error_details: { type: 'orphan_detected', reason: 'process_disappeared' },
  };
  const proof = result.coding_pathway_verification;
  proof.actor = result.coding_pathway_selection.actor;
  result.ship_candidate = { task_id: id, stage: 'candidate', actor: proof.actor, repo: payload.base_repo,
    pr_number: 7106, pr_url: proof.pr_url, head_sha: HEAD,
    evidence: proof.evidence.map(item => ({path: item.ref, sha256: item.sha256})) };
  result.independent_e2e = independentFixture(payload, result);
  await db.query(
    "INSERT INTO tasks(id,task_type,status,payload,result) VALUES($1,'codex_dev','failed',$2,$3)",
    [id, payload, result],
  );
  const pool = {
    query: (...args) => db.query(...args),
    connect: async () => ({ query: (...args) => db.query(...args), release() {} }),
  };
  const deps = {
    pool,
    taskId: id,
    verifyDirector: async () => null, verifyDelivery: async () => true,
    readPr: async () => ({
      url: 'https://github.com/perfectuser21/cecelia/pull/7106', state: 'MERGED', headRefOid: HEAD,
      mergedAt: '2026-12-01T10:40:49Z', mergeCommit: { oid: MERGE },
    }),
    terminalHook: vi.fn(),
  };
  await expect(reconcileVerifiedMerge(deps)).resolves.toMatchObject({ status: 'completed', replay: false });
  await expect(reconcileVerifiedMerge(deps)).resolves.toMatchObject({ status: 'completed', replay: true });
  const stored = (await db.query('SELECT status,pr_status,pr_merged_at,result FROM tasks WHERE id=$1', [id])).rows[0];
  expect(stored).toMatchObject({ status: 'completed', pr_status: 'merged' });
  expect(stored.pr_merged_at.toISOString()).toBe('2026-12-01T10:40:49.000Z');
  expect(stored.result.coding_pathway_selection).toEqual(result.coding_pathway_selection);
  expect(stored.result.coding_pathway_verification).toEqual(result.coding_pathway_verification);
  expect((await db.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='verified_merge_reconciled'", [id])).rows[0].n).toBe(1);
});

it.each(['原始','旧执行失败','追加关联'])('孤儿任务按独立证据和 GitHub 合并事实只完成一次，%s', async scenario => {
  const recovery = scenario === '旧执行失败';
  const id = randomUUID(), payload = {repo:'cecelia', branch:'cp-test', work_kind:'coding_mutation',base_sha:'b'.repeat(40)};
  const {coding_pathway_selection:selection} = codingReceipt(id);
  const repo='perfectuser21/cecelia', pr_url=`https://github.com/${repo}/pull/31`, digest='c'.repeat(64);
  const candidate={schema_version:1,task_id:id,stage:'candidate',actor:selection.actor,repo,pr_url,pr_number:31,
    head_sha:HEAD,pr_state:'OPEN',merged:false,dod_evidence:{[selection.acceptance[0]]:digest},
    evidence:[{verifier:'independent',head_sha:HEAD,path:'/tmp/verifier',result:'PASS',command:'node --test',sha256:digest}]};
  const result={coding_pathway_selection:selection,ship_candidate:candidate};
  if (scenario === '追加关联') {
    Object.assign(payload,{headed_manual:'true',routing_receipt_id:randomUUID()});
    const report = candidate.evidence[0];
    report.base_sha = 'd'.repeat(40);
    report.sha256 = 'e'.repeat(64);
    candidate.evidence.push({path:'/tmp/original',command:'node --test',result:'通过',sha256:digest});
    candidate.dod_report_link = {criterion:selection.acceptance[0],original_sha256:digest,
      report_sha256:report.sha256,verifier:report.verifier,head_sha:HEAD,base_sha:report.base_sha};
  }
  if (recovery) {
    Object.assign(payload,{headed_manual:'true',routing_receipt_id:randomUUID()});
    candidate.evidence[0].base_sha='d'.repeat(40);
    result.coding_pathway_qa_failure=previousExecution(candidate,selection,payload.base_sha);
  }
  await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result,executor_kind) VALUES($1,'dev','in_progress',$2,$3,$4,'headed-session')",
    [id,selection.actor,payload,result]);
  const {buildTerminalUpdate}=await import('../../lib/task-terminal.js');
  const {codingPathwayReadbackTerminalStatus, CODING_PATHWAY_COMPLETION_SQL}=await import('../../lib/coding-pathway-completion.js');
  const failure=buildTerminalUpdate(id,'failed',{mergePayload:{error_details:{type:'orphan_detected'}}});
  expect((await db.query(failure.sql,failure.params)).rowCount).toBe(1);
  const load=async()=> (await db.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  const orphan=await load();
  expect(orphan.claimed_by).toBeNull();
  const ship_terminal={schema_version:1,task_id:id,actor:selection.actor,repo,pr_url,pr_number:31,
    head_sha:HEAD,pr_state:'MERGED',merge_sha:MERGE,pending_criteria:[]};
  const stored={...result,ship_terminal};
  for (const [change,allowed] of [
    [{},true], [{status:'in_progress'},false], [{claimed_by:'wrong'},false],
    [{payload:{...payload,error_details:{type:'failed'}}},false],
    [{result:{...stored,ship_candidate:{...candidate,actor:'other'}}},false],
  ]) {
    const gate=await db.query(`SELECT ${CODING_PATHWAY_COMPLETION_SQL} AS allowed FROM jsonb_populate_record(NULL::tasks,$1) AS tasks`,
      [{...orphan,result:stored,...change}]);
    expect(gate.rows[0].allowed).toBe(allowed);
  }
  if (candidate.dod_report_link) {
    const link = candidate.dod_report_link;
    for (const change of [undefined, ...Object.keys(link).map(key => ({...link,[key]:'0'.repeat(link[key].length)}))]) {
      const altered = {...stored,ship_candidate:{...candidate,dod_report_link:change}};
      const gate = await db.query(`SELECT ${CODING_PATHWAY_COMPLETION_SQL} AS allowed FROM jsonb_populate_record(NULL::tasks,$1) AS tasks`,
        [{...orphan,result:altered}]);
      expect(gate.rows[0].allowed).toBe(false);
    }
  }
  const deps={pool:{query:(...args)=>db.query(...args),connect:async()=>({query:(...args)=>db.query(...args),release(){}})},
    taskId:id,verifyDirector:async()=>null,verifyDelivery:async()=>true,terminalHook:vi.fn(),readPr:async()=>({
      url:pr_url,state:'MERGED',headRefOid:HEAD,mergedAt:'2026-12-01T10:40:49Z',mergeCommit:{oid:MERGE},
    })};
  await expect(reconcileVerifiedMerge(deps)).resolves.toMatchObject({status:'completed',replay:false});
  expect(codingPathwayReadbackTerminalStatus(await load(),id)).toBe('completed');
  if (recovery) expect((await load()).result.coding_pathway_qa_failure).toEqual(result.coding_pathway_qa_failure);
  await expect(reconcileVerifiedMerge(deps)).resolves.toMatchObject({status:'completed',replay:true});
  await db.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',$2) WHERE id=$1",[id,JSON.stringify('f'.repeat(40))]);
  await expect(reconcileVerifiedMerge(deps)).rejects.toMatchObject({code:'VERIFIED_MERGE_TERMINAL_CONFLICT'});
});

it('SQL 结单门逐项核实跨仓报告关联及所有独立报告的基线', async () => {
  const {CODING_PATHWAY_COMPLETION_SQL} = await import('../../lib/coding-pathway-completion.js');
  const {task, links, candidate} = frozenShippingTask(randomUUID());
  const {task_id, actor, repo, pr_url, pr_number, head_sha} = candidate;
  task.result.ship_terminal = {schema_version:1, task_id, actor, repo, pr_url, pr_number,
    head_sha, pr_state:'MERGED', merge_sha:MERGE, pending_criteria:[]};
  async function allowed(change) {
    task.result.ship_candidate = {...candidate, dod_report_links:links, ...change};
    const gate = await db.query(`SELECT ${CODING_PATHWAY_COMPLETION_SQL} AS allowed FROM jsonb_populate_record(NULL::tasks,$1) AS tasks`, [task]);
    return gate.rows[0].allowed;
  }
  expect(await allowed({})).toBe(true);
  const [link] = links;
  for (const dod_report_links of [undefined, null, {}, [], [link, link], [link, {}],
    ...Object.keys(link).map(key=>[{...link,[key]:'0'.repeat(link[key].length)}])]) {
    expect(await allowed({dod_report_links})).toBe(false);
  }
  expect(await allowed({dod_report_link:link})).toBe(false);
  const audit = candidate.evidence[2];
  for (const report of [{...audit, sha256:'8'.repeat(64)}, {...audit, base_sha:'8'.repeat(40)}]) {
    expect(await allowed({evidence:[...candidate.evidence, report]})).toBe(false);
  }
});

it('受保护复核只恢复已退出的误阻塞原单，原始证据不变，重放不重复交接', async () => {
  const id = randomUUID(), authority_id = randomUUID();
  const {task, candidate, links:[link]} = frozenShippingTask(id);
  task.description = '仅验收原始候选';
  candidate.actor = task.claimed_by = task.result.coding_pathway_selection.actor = 'interactive-dev-skill';
  const epoch = '2026-12-23 12:00:00.123456+00', authority_epoch = '2026-12-24 12:00:00.654321+00';
  const thread_id = randomUUID(), supervisor_pid = 7890;
  const owner_sha256 = '9'.repeat(64);
  const snapshot = createHash('sha256').update(JSON.stringify([id,task.description,task.payload,task.result],
    (_, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value)).digest('hex');
  const grant = {id, epoch, owner_sha256, snapshot, criterion:link.criterion, authority_id, authority_epoch,
    authority_owner_sha256:'a'.repeat(64), thread_id, supervisor_pid};
  const proof = {authority_id, epoch, owner_sha256, thread_id, supervisor_pid,
    checked_at:new Date().toISOString(), artifacts:candidate.evidence.map(e => e.sha256),
    status:'blocked', client_exited:true, supervisor_exited:true, stop_requested:false};
  await db.query(`INSERT INTO tasks(id,task_type,status,claimed_by,claimed_at,description,payload,result,executor_kind,
      blocked_reason,blocked_detail,blocked_at)
    VALUES($1,'dev','blocked',$2,$3,$4,$5,$6,'headed-session','pr_not_merged','{"message":"PR_MERGE_UNVERIFIED"}',now())`,
    [id,task.claimed_by,epoch,task.description,task.payload,task.result]);
  await db.query(`
    CREATE TEMP TABLE task_leases(task_id uuid,claimed_at timestamptz,claimer text,source text DEFAULT 'claim',
      lease_until timestamptz,released_at timestamptz,release_reason text);
    CREATE TEMP TABLE pending_actions(status text,params jsonb,context jsonb,signature text);
    CREATE TEMP TABLE task_dependencies(from_task_id uuid,status text,edge_type text);
    CREATE TEMP TABLE initiative_runs(current_task_id uuid);
    CREATE TEMP TABLE kernel_controller_sessions(task_id uuid,status text);
    CREATE TEMP TABLE capacity_reservations(task_id uuid,status text);
    CREATE TEMP TABLE device_locks(locked_by text);
    CREATE TEMP TABLE callback_queue(task_id uuid,processed_at timestamptz);
    CREATE TEMP TABLE harness_gaps(source_task_id uuid,status text);
    CREATE TEMP TABLE harness_gap_dependencies(source_task_id uuid,status text);
    CREATE TEMP TABLE headed_task_takeovers(task_id uuid);
    CREATE TEMP TABLE projection_commands(entity_id uuid,entity_type text,command_type text)`);
  await db.query(`INSERT INTO tasks(id,task_type,status,claimed_by,claimed_at,payload,executor_kind)
    VALUES($1,'dev','in_progress',$2,$3,$4,'headed-session')`,
    [authority_id,task.claimed_by,authority_epoch,{...task.payload,repo:'cecelia',branch:'cp-12242045-reconcile-blocked'}]);
  await db.query(`INSERT INTO task_leases(task_id,claimed_at,claimer,lease_until,released_at,release_reason)
    VALUES($1,$2,$3,now()-interval '1 hour',now(),'task_terminal'),($4,$5,$3,now()+interval '1 hour',null,null)`,
    [id,epoch,task.claimed_by,authority_id,authority_epoch]);
  await db.query(`INSERT INTO task_events(task_id,event_type,payload)
    SELECT id,'pstack_supervisor_bound',jsonb_build_object('epoch',extract(epoch from claimed_at)::text,
      'owner_sha256',CASE WHEN id=$1 THEN $3::text ELSE $4::text END) FROM tasks WHERE id IN ($1,$2)`,
    [id,authority_id,owner_sha256,'a'.repeat(64)]);
  const pool = {query:(...args)=>db.query(...args),connect:async()=>({query:(...args)=>db.query(...args),release(){}})};
  const terminalHook = vi.fn();
  const pr = {url:candidate.pr_url,state:'MERGED',headRefOid:candidate.head_sha,baseRefName:'main',
    headRefName:task.payload.branch,isCrossRepository:false,mergedAt:'2026-12-23T13:00:00Z',mergeCommit:{oid:MERGE}};
  const github = {bucket:'pass', base:task.payload.base_sha};
  const read = async args => {
    if (args[0] === 'pr') return [{name:'required',bucket:github.bucket}];
    if (args[1].includes('/compare/')) return {status:'ahead',ancestor:MERGE};
    if (args[1].includes('/commits/')) return {base:github.base};
    return 'main';
  };
  let authorized = true;
  const readPr = vi.fn(async () => pr);
  const router = createCodingMergeGateRouter({pool, reconcileMerge:opts => reconcileVerifiedMerge({...opts,
    historyGrant:authorized ? grant : undefined, readPr, verifyDelivery:(t,p)=>verifyCodingDelivery(t,p,read), terminalHook})});
  const server = express().use(express.json()).use(router).listen(0,'127.0.0.1');
  await once(server,'listening');
  const token = randomUUID();
  vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);
  async function post(history = proof, auth = token) {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/reconcile',{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+auth},
      body:JSON.stringify({task_id:id,history})});
    return {status:response.status,body:await response.json()};
  }
  try {
    expect(await post(proof,'wrong')).toMatchObject({status:401});
    const refused = reason => ({status:409,body:{code:'VERIFIED_MERGE_'+reason}});
    authorized = false;
    expect(await post()).toMatchObject(refused('TASK_INELIGIBLE'));
    authorized = true;
    for (const change of [{authority_id:randomUUID()}, {supervisor_exited:false}, {client_exited:false},
      {unexpected:true}, {checked_at:'2000-01-01T00:00:00Z'}, {thread_id:randomUUID()}, {stop_requested:true},
      {artifacts:proof.artifacts.slice(1)}, {owner_sha256:'1'.repeat(64)}, {epoch:authority_epoch}]) {
      expect(await post({...proof,...change}),JSON.stringify(change)).toMatchObject(refused('HOST_UNVERIFIED'));
    }
    expect(readPr).not.toHaveBeenCalled();
    const holder = scratchClient();
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('headed_task_owner:'||$1::text,0))",[id]);
      expect(await post()).toMatchObject(refused('ACTIVE_EXECUTION'));
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    for (const [reason,sql,key,undo] of [
      ['SUPERVISOR_INVALID',
        "UPDATE task_events SET payload=jsonb_set(payload,'{owner_sha256}',to_jsonb(repeat('b',64))) WHERE task_id=$1",
        authority_id,
        "UPDATE task_events SET payload=jsonb_set(payload,'{owner_sha256}',to_jsonb(repeat('a',64))) WHERE task_id=$1"],
      ['LEASE_INVALID',"UPDATE task_leases SET lease_until=now()+interval '1 hour',released_at=null WHERE task_id=$1",id,
        "UPDATE task_leases SET lease_until=now()-interval '1 hour',released_at=now() WHERE task_id=$1"],
      ['SNAPSHOT_CHANGED',"UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1",id,
        "UPDATE tasks SET claimed_at=claimed_at-interval '1 microsecond' WHERE id=$1"],
      ['TASK_INELIGIBLE',"UPDATE tasks SET blocked_reason='approval_required' WHERE id=$1",id,
        "UPDATE tasks SET blocked_reason='pr_not_merged' WHERE id=$1"],
      ['AUTHORITY_INVALID',"UPDATE tasks SET status='cancelled' WHERE id=$1",authority_id,
        "UPDATE tasks SET status='in_progress' WHERE id=$1"],
      ['APPROVAL_REQUIRED',"INSERT INTO pending_actions(status,params) VALUES('pending',jsonb_build_object('task_id',$1::text))",id,
        "DELETE FROM pg_temp.pending_actions WHERE params->>'task_id'=$1"],
      ['DEPENDENCY_PENDING',"INSERT INTO task_dependencies VALUES($1,'pending','hard')",id,
        "DELETE FROM pg_temp.task_dependencies WHERE from_task_id=$1"],
      ['ACTIVE_EXECUTION',"INSERT INTO task_runs(task_id,status) VALUES($1,'running')",id,
        "DELETE FROM pg_temp.task_runs WHERE task_id=$1"],
      ['STOP_REQUESTED',"INSERT INTO projection_commands VALUES($1,'tasks','cancel_requested')",id,
        "DELETE FROM pg_temp.projection_commands WHERE entity_id=$1"],
      ['SUPERVISOR_INVALID',"UPDATE task_events SET event_type='unknown' WHERE task_id=$1",id,
        "UPDATE task_events SET event_type='pstack_supervisor_bound' WHERE task_id=$1"],
    ]) {
      await db.query(sql,[key]);
      expect(await post(),sql).toMatchObject(refused(reason));
      await db.query(undo,[key]);
    }
    readPr.mockImplementationOnce(async () => {
      await db.query("UPDATE pg_temp.tasks SET result=result||'{\"intervening_change\":true}'::jsonb WHERE id=$1",[id]);
      return pr;
    });
    expect(await post()).toMatchObject(refused('SNAPSHOT_CHANGED'));
    expect((await db.query('SELECT result FROM tasks WHERE id=$1',[id])).rows[0].result)
      .toEqual({...task.result,intervening_change:true});
    await db.query("UPDATE pg_temp.tasks SET result=result-'intervening_change' WHERE id=$1",[id]);
    github.bucket = 'fail';
    expect(await post()).toMatchObject(refused('GITHUB_MISMATCH'));
    github.bucket = 'pass';
    github.base = '0'.repeat(40);
    expect(await post()).toMatchObject(refused('GITHUB_MISMATCH'));
    github.base = task.payload.base_sha;
    expect((await db.query('SELECT status,result FROM tasks WHERE id=$1',[id])).rows[0])
      .toEqual({status:'blocked',result:task.result});
    expect(await post()).toMatchObject({status:200,body:{status:'completed',replay:false}});
    expect(await post()).toMatchObject({status:200,body:{status:'completed',replay:true}});
    const row = (await db.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
    expect(row).toMatchObject({status:'completed',blocked_reason:null,blocked_detail:null,blocked_at:null});
    expect(row.result.ship_candidate).toEqual({...candidate,dod_report_links:[link]});
    expect(row.result.ship_terminal).toMatchObject({merge_sha:MERGE,pending_criteria:[]});
    expect(row.result.handoff).toMatchObject({verdict:'PASS',next_steps:[]});
    expect(terminalHook).toHaveBeenCalledTimes(1);
    expect((await db.query("SELECT * FROM task_events WHERE task_id=$1 AND event_type='verified_merge_reconciled'",[id])).rowCount).toBe(1);
    await db.query("UPDATE pg_temp.tasks SET description='已变化' WHERE id=$1",[id]);
    expect(await post()).toMatchObject(refused('SNAPSHOT_CHANGED'));
    await db.query("UPDATE pg_temp.tasks SET description=$2 WHERE id=$1",[id, task.description]);
    await db.query("UPDATE pg_temp.tasks SET result=jsonb_set(result,'{handoff,verdict}',to_jsonb('FAIL'::text)) WHERE id=$1",[id]);
    expect(await post()).toMatchObject(refused('TERMINAL_CONFLICT'));
  } finally {
    vi.unstubAllEnvs();
    server.close();
  }
});
