import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { privateFixtureDatabase } from '../fixtures/private-fixture-db.js';
import { directory } from '../../execution-directory/directory.js';
import { assertRegisteredCodingRoute } from '../../execution-directory/registered-coding-repository.js';
import { selectNextDispatchableTask } from '../../dispatch-helpers.js';

const pool = vi.hoisted(() => ({query:vi.fn()}));
vi.mock('../../db.js', () => ({ default:pool }));
vi.mock('../../actions.js', () => ({ updateTask:vi.fn(), createTask:vi.fn() }));
vi.mock('../../quarantine.js', () => ({ handleTaskFailure:vi.fn() }));
vi.mock('../../slot-allocator.js', () => ({ shouldBypassBackpressure:() => false }));

const aggregate = 'ce131cc2-1a0a-47e3-b6b8-08ad9ec4199f';
const repo = 'perfectuser21/zenithjoy-skills';
const otherRepo = 'perfectuser21/other-product';
const profiles = ['managed-coding-registered', 'managed-coding-registered-qa'];
const grants = profiles.map(profile_id => ({profile_id,repo_scope:[repo],surface:'harness',
  provider:'codex',account_id:'team6',state:'active'}));
let fixture;
beforeEach(async () => {
  fixture = await privateFixtureDatabase('registeredprojectgate', async db => {
    await db.query(`CREATE TABLE tasks (
      id uuid PRIMARY KEY, title text, description text, prd_content text, status text, priority text DEFAULT 'P1',
      started_at timestamptz, updated_at timestamptz DEFAULT now(), queued_at timestamptz DEFAULT now(),
      created_at timestamptz DEFAULT now(), payload jsonb, task_type text, metadata jsonb DEFAULT '{}',
      project_id uuid, goal_id uuid, claimed_by text, claimed_at timestamptz, executor_kind text);
      CREATE TABLE work_routing_receipts (id uuid PRIMARY KEY, task_id uuid, anchor_generation integer DEFAULT 1,
        created_at timestamptz DEFAULT now(), repo text, pipeline text DEFAULT 'agent_development', map_scope jsonb,
        router_version text DEFAULT 'work-router-v1', work_kind text DEFAULT 'coding_mutation',
        canonical_task_type text DEFAULT 'codex_dev', orchestrator text DEFAULT 'codex-bridge',
        impact_contract_required boolean DEFAULT false, change_kind text DEFAULT 'bugfix',
        map_scope_validation_version text DEFAULT 'active-business-node-v1', supersedes_receipt_id uuid, evidence jsonb);
      CREATE TABLE initiative_runs(current_task_id uuid, orchestrator_version text);
      CREATE TABLE map_scope_repositories(repo text,adapter_config jsonb);
      CREATE TABLE task_dependencies (from_task_id uuid, to_task_id uuid, edge_type text);
      CREATE TABLE harness_gap_dependencies (source_task_id uuid, status text);`);
    for (const physical of [repo, otherRepo]) {
      await db.query('INSERT INTO map_scope_repositories VALUES ($1,$2)',[physical.split('/')[1],{source_repo:physical}]);
    }
  });
  pool.query.mockImplementation((...args) => fixture.client.query(...args));
});
afterEach(async () => {
  pool.query.mockReset();
  await fixture?.close();
});

function select(permissions=grants) {
  const snapshot={version:'test',expiresAt:Date.now()+30_000,nodes:[{canonical_id:'us-mac-m4',state:'active',
    machine_status:'active',endpoints:{worker:'http://localhost:5231/'},grants:permissions}]};
  return directory.withSnapshot(snapshot,() => selectNextDispatchableTask(null));
}

async function task({project=aggregate,status='queued',type='codex_dev',payload={}}={}) {
  const id=randomUUID();
  await fixture.client.query('INSERT INTO tasks(id,title,project_id,status,task_type,payload) VALUES($1,$2,$3,$4,$5,$6)',
    [id,'fixture',project,status,type,payload]);
  return id;
}

async function registered({project=aggregate,status='queued',receipt='current',physical=repo,headed=false}={}) {
  const receiptId=randomUUID();
  const evidence={registered_coding:true,base_ref:'refs/heads/main',base_repo:physical,base_sha:'a'.repeat(40),branch:'cp-product'};
  const slug=physical.split('/')[1];
  const payload={...evidence,change_kind:'bugfix',work_kind:'coding_mutation',repo:slug,map_scope:['skill_distribution'],routing_receipt_id:receiptId};
  if (headed) {
    delete payload.registered_coding;
    delete evidence.registered_coding;
    payload.headed_manual=true;
  }
  const id=await task({project,status,type:headed?'dev':'codex_dev',payload});
  if(receipt!=='missing') {
    await fixture.client.query('INSERT INTO work_routing_receipts(id,task_id,repo,map_scope,evidence) VALUES($1,$2,$3,$4,$5)',
      [receiptId,id,slug,JSON.stringify(payload.map_scope),receipt==='mismatch'?{...evidence,branch:'cp-false'}:evidence]);
  }
  if (headed) await fixture.client.query(`UPDATE work_routing_receipts SET pipeline='headed_development',
    canonical_task_type='dev',orchestrator='headed-session',impact_contract_required=true WHERE id=$1`,[receiptId]);
  if(receipt==='superseded') {
    await fixture.client.query('INSERT INTO work_routing_receipts(id,task_id,repo,evidence,anchor_generation,supersedes_receipt_id) VALUES($1,$2,$3,$4,2,$5)',
      [randomUUID(),id,slug,evidence,receiptId]);
  }
  return id;
}

async function otherProjectWork(project=aggregate) {
  return registered({project,status:'in_progress',physical:otherRepo});
}

it.each([['既有聚合项目',aggregate],['新建项目',randomUUID()]])('%s 跨仓在途编码时可派发正式登记原单', async (_name,project) => {
  await otherProjectWork(project);
  const id=await registered({project});
  const {rows:[candidate]}=await fixture.client.query('SELECT * FROM tasks WHERE id=$1',[id]);
  await expect(assertRegisteredCodingRoute(fixture.client,candidate,repo)).resolves.toMatchObject({task_id:id});
  expect((await select())?.id).toBe(id);
});

it('同仓在途编码继续互斥', async () => {
  await registered({status:'in_progress'});
  await registered();
  expect(await select()).toBeNull();
});

it('无法确认在途任务路由时保持项目互斥', async () => {
  const project=randomUUID();
  await task({project,status:'in_progress',type:'research'});
  await registered({project});
  expect(await select()).toBeNull();
});

it('同仓旧 headed 开发仍互斥', async () => {
  await registered({status:'in_progress',headed:true});
  await registered();
  expect(await select()).toBeNull();
});

it('已证实只读的同仓评审不占用开发范围', async () => {
  const receipt=randomUUID();
  const payload={repo:repo.split('/')[1],work_kind:'coding_review',routing_receipt_id:receipt};
  const peer=await task({status:'in_progress',type:'code_review',payload});
  await fixture.client.query(`INSERT INTO work_routing_receipts(id,task_id,repo,work_kind,change_kind,pipeline,
    canonical_task_type,orchestrator,map_scope,impact_contract_required,evidence)
    VALUES($1,$2,$3,'coding_review',NULL,'code_review','code_review','code_review','[]',false,$4)`,
  [receipt,peer,payload.repo,{mutation_intent:'read_only'}]);
  const id=await registered();
  expect((await select())?.id).toBe(id);
});

it.each(['missing','mismatch','superseded'])('拒绝 %s 的路由收据',async receipt => {
  await otherProjectWork();
  await registered({receipt});
  expect(await select()).toBeNull();
});

it.each([0,1])('撤去第 %i 份单仓授权时保持互斥',async index => {
  await otherProjectWork();
  await registered();
  expect(await select(grants.filter((_,i)=>i!==index))).toBeNull();
});

it('跨仓授权不能代替精确单仓权限',async () => {
  await otherProjectWork();
  await registered();
  expect(await select(grants.map(g=>({...g,repo_scope:[repo,'perfectuser21/other-product']})))).toBeNull();
});

it('登记仓仍受未完成的任务依赖约束',async () => {
  const dependency=await task({status:'in_progress',type:'research'});
  const id=await registered();
  await fixture.client.query('INSERT INTO task_dependencies VALUES($1,$2,$3)',[id,dependency,'hard']);
  expect(await select()).toBeNull();
});
