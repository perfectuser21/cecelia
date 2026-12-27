import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const target = new URL(process.env.TEST_DB_URL);
if (!['localhost','127.0.0.1'].includes(target.hostname) || target.pathname !== '/cecelia_scratch' || target.search || target.hash) {
  throw Error('director_fixture_requires_local_scratch');
}
const runtime = vi.hoisted(() => vi.fn(async task => ({task_id:task.id})));
vi.mock('../../lib/director-runtime-proof.js',()=>({verifyProjectlessDirectorRuntime:runtime}));
const schema='director_projectless_'+randomUUID().replaceAll('-','');
const pool=new pg.Pool({connectionString:process.env.TEST_DB_URL});
let db, contender;
const id=randomUUID(), routeId=randomUUID(), base='b'.repeat(40), head='a'.repeat(40), merge='c'.repeat(40);
const url='https://github.com/perfectuser21/cecelia/pull/7550';
const identity={schema_version:1,task_id:id,actor:'owner',repo:'perfectuser21/cecelia',pr_number:7550,pr_url:url,head_sha:head};
const task={id,project_id:null,status:'in_progress',task_type:'dev',executor_kind:'headed-session',claimed_by:'owner',
  payload:{headed_manual:'true',orchestrator:'headed-session',work_kind:'coding_mutation',repo:'cecelia',change_kind:'feature',
    branch:'cp-projectless',base_sha:base,routing_receipt_id:routeId},
  result:{coding_pathway_selection:{actor:'owner'},ship_candidate:{...identity,branch:'cp-projectless',
    stage:'candidate',pr_state:'OPEN',merged:false}}};
const pr={url,state:'MERGED',baseRefName:'main',headRefName:'cp-projectless',isCrossRepository:false,headRefOid:head,mergeCommit:{oid:merge}};
const patch={ship_terminal:{...identity,pr_state:'MERGED',merge_sha:merge,pending_criteria:[]},
  handoff:{schema_version:1,task_id:id,verdict:'PASS',artifacts:{pr_urls:[url]}}};

beforeAll(async()=>{
  await pool.query(`CREATE SCHEMA "${schema}"`);
  db=await pool.connect(); contender=await pool.connect();
  for (const connection of [db,contender]) await connection.query(`SET search_path TO "${schema}"`);
  await db.query(`CREATE TABLE work_routing_receipts(id uuid PRIMARY KEY,task_id uuid,supersedes_receipt_id uuid,
    anchor_generation int,created_at timestamptz,router_version text,work_kind text,canonical_task_type text,pipeline text,
    orchestrator text,change_kind text,repo text,impact_contract_required boolean,map_scope_validation_version text,evidence jsonb);
    CREATE TABLE initiative_runs(current_task_id uuid,orchestrator_version text)`);
  await db.query(`INSERT INTO work_routing_receipts VALUES($1,$2,null,1,now(),'work-router-v1','coding_mutation','dev',
    'headed_development','headed-session','feature','cecelia',true,'active-business-node-v1',$3)`,
    [routeId,id,{base_sha:base,branch:'cp-projectless'}]);
});
afterAll(async()=>{ db?.release();contender?.release();await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end(); });

it('真实 PostgreSQL 中完成入口锁定原路由，证明完成前不能并发改写',async()=>{
  const {directorCompletion,verifyDirectorDelivery}=await import('../../lib/director-delivery.js');
  const verify=(t,p,opts)=>verifyDirectorDelivery(t,p,{...opts,changes:async()=>true});
  await db.query('BEGIN');
  try {
    const result=await directorCompletion(task,pr,patch,verify,{db});
    expect(result).toMatchObject({director_runtime:{task_id:id},...patch});
    expect(result).not.toHaveProperty('director_delivery');
    await contender.query('BEGIN');
    try {
      await expect(contender.query('SELECT id FROM work_routing_receipts WHERE id=$1 FOR UPDATE NOWAIT',[routeId]))
        .rejects.toMatchObject({code:'55P03'});
    } finally { await contender.query('ROLLBACK'); }
  } finally { await db.query('ROLLBACK'); }
});
