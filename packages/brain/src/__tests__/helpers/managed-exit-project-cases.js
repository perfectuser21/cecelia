import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

export function managedExitProjectCases({ fixture, task, select, pendingExit }) {

it('历史无候选退出经定向核验后释放同项目串行位置，后继可真实认领', async () => {
  const { recoverExitedManagedCoding } = await import('../../lib/managed-coding-exit-targeted.js');
  const { claimDispatchCandidate } = await import('../../lib/project-dispatch.js');
  const id = await task({status:'in_progress',payload:{repo:'cecelia',base_repo:'perfectuser21/cecelia',
    base_sha:'a'.repeat(40),branch:'cp-previous',work_kind:'coding_mutation',orchestrator:'codex-bridge'}});
  const run = randomUUID(), actor = 'brain-tick-7';
  const fields = { task_id:id,run_id:run,repo:'perfectuser21/cecelia',branch:'cp-previous',machine_id:'us-mac-m4',account_id:'team6' };
  const launch = { ...fields,schema_version:'fleet-coding-start/v1',status:'accepted' };
  const db = fixture().createPool(3);
  const {rows:[owner]} = await db.query(`UPDATE tasks SET claimed_by=$2,claimed_at=NOW(),executor_kind='external-worker',
    payload=payload||$3::jsonb,result=jsonb_build_object('coding_pathway_selection',jsonb_build_object('actor',$2::text))
    WHERE id=$1 RETURNING claimed_at::text AS epoch`,[id,actor,{current_run_id:run}]);
  const receipt={...fields,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null,
    claimed_by:actor,claimed_at:owner.epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await db.query(`INSERT INTO task_runs(task_id,run_id,status,started_at,ended_at,error_message,context,result)
    VALUES($1,$2,'failed',NOW()-interval '1 minute',NOW(),'managed_coding_worker_exited',$3,$4)`,
  [id,run,{coding_launch:launch},{managed_coding_exit:receipt,exit_code:1}]);
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[id,receipt]);
  const next=await task({payload:{repo:'cecelia'}});
  expect(await select()).toBeNull();
  const result=await recoverExitedManagedCoding({pool:db,taskId:id,request:{claimer:actor,claim_epoch:owner.epoch,run_id:run}},
    {inspect:async()=>({...fields,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})});
  expect(result).toEqual({status:'blocked'});
  await db.query("INSERT INTO capacity_reservations VALUES($1,'active')",[id]);
  expect(await select([])).toBeNull();
  await db.query("DELETE FROM capacity_reservations WHERE task_id=$1",[id]);
  const candidate=await select([]);
  expect(candidate?.id).toBe(next);
  expect((await claimDispatchCandidate(db,candidate,'runner')).rows[0].id).toBe(next);
  expect((await db.query('SELECT status,result FROM tasks WHERE id=$1',[id])).rows[0]).toEqual({status:'blocked',result:{coding_pathway_selection:{actor}}});
  expect((await db.query('SELECT result FROM task_runs WHERE run_id=$1',[run])).rows[0].result.managed_coding_exit).toEqual(receipt);
});

it('原单续接后真实选择和项目认领保留旧基线及历史退出', async () => {
  const {seedNoChange}=await import('./no-change-seed.js');
  const {activateManagedResume}=await import('../../lib/managed-resume.js');
  const {verifyManagedResumeGithub}=await import('../../lib/managed-resume-github.js');
  const {claimDispatchCandidate}=await import('../../lib/project-dispatch.js');
  await fixture().client.query(`ALTER TABLE tasks ADD COLUMN area_id uuid, ADD COLUMN pr_status text,
    ADD COLUMN pr_merged_at timestamptz, ADD COLUMN blocked_detail jsonb, ADD COLUMN completed_at timestamptz;
    ALTER TABLE task_leases ADD COLUMN source text`);
  const db=fixture().createPool(4), {input,identity}=await seedNoChange(db);
  await db.query('UPDATE tasks SET result=NULL WHERE id=$1',[input.task_id]);
  const base='a'.repeat(40),main='b'.repeat(40);
  const evidence=name=>({actor:input.authority_claimer,evidence:name,evidence_sha256:'c'.repeat(64)});
  const workspace={...evidence('workspace'),repo:identity.repo,branch:identity.branch,head:base,clean:true,path:'/isolated/worktree'};
  const lineage={...evidence('lineage'),task_id:input.task_id,run_id:input.run_id,claimer:input.claimer,
    claim_epoch:input.claim_epoch,verified:true};
  input.report=JSON.stringify({schema_version:'managed-resume-review/v1',task_id:input.task_id,run_id:input.run_id,
    claimer:input.claimer,claim_epoch:input.claim_epoch,approved_by:input.authority_claimer,verdict:'PASS',
    workspace_inspection:workspace,lineage_inspection:lineage,evidence_review:{actor:input.authority_claimer,
      result:'PASS',method:'sha256',entries:[workspace,lineage].map(e=>({ref:e.evidence,sha256:e.evidence_sha256,verified:true}))}});
  const readRemote=details=>verifyManagedResumeGithub(details,async path=>path.includes('/git/ref/') ? null
    : path.includes('/pulls?') ? [] : path.includes('/branches/main') ? {commit:{sha:main}}
    : {base_commit:{sha:base},merge_base_commit:{sha:base},status:'ahead'});
  expect(await select([])).toBeNull();
  expect(await activateManagedResume({pool:db,input},{readRemote,readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
    inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})}))
    .toEqual({status:'activated'});
  const candidate=await select([]);
  expect(candidate?.id).toBe(input.task_id);
  expect(candidate.payload.base_sha).toBe(base);
  const claimed=await claimDispatchCandidate(db,candidate,'resume-scheduler');
  expect(claimed.rows[0]?.id).toBe(input.task_id);
  const row=(await db.query('SELECT payload,result,claimed_by FROM tasks WHERE id=$1',[input.task_id])).rows[0];
  expect(row.claimed_by).toBe('resume-scheduler');expect(row.payload.base_sha).toBe(base);expect(row.result).toBeNull();
  const history=await db.query('SELECT run_id,status,result FROM task_runs WHERE task_id=$1',[input.task_id]);
  expect(history.rows).toHaveLength(1);expect(history.rows[0].run_id).toBe(input.run_id);
  expect(history.rows[0].result.managed_coding_exit.claimed_at).toBe(input.claim_epoch);
});

it('有交付候选的失败运行不能借无候选路径释放项目', async () => {
  const {id,db} = await pendingExit();
  await db.query(`UPDATE task_runs SET status='failed',ended_at=NOW(),error_message='managed_coding_worker_exited',
    result=result||jsonb_build_object('exit_code',1) WHERE task_id=$1`,[id]);
  await task({payload:{repo:'cecelia'}});
  expect(await select()).toBeNull();
});

it('无改动受保护结单前硬依赖阻断，完成后后继真实选中并领取', async () => {
  const {seedNoChange}=await import('./no-change-seed.js');
  const {completeNoChange}=await import('../../lib/no-change-review.js');
  const {claimDispatchCandidate}=await import('../../lib/project-dispatch.js');
  await fixture().client.query(`ALTER TABLE tasks ADD COLUMN area_id uuid, ADD COLUMN pr_status text,
    ADD COLUMN pr_merged_at timestamptz, ADD COLUMN blocked_detail jsonb, ADD COLUMN completed_at timestamptz;
    ALTER TABLE task_leases ADD COLUMN source text`);
  const db=fixture().createPool(3);
  const {input,main,identity}=await seedNoChange(db);
  const next=await task({project:null,payload:{repo:'cecelia'}});
  await db.query("INSERT INTO task_dependencies(from_task_id,to_task_id,edge_type) VALUES($1,$2,'hard')",[next,input.task_id]);
  expect(await select([])).toBeNull();
  const done=await completeNoChange({pool:db,input},{readMain:async()=>main,terminalHook:async()=>{},
    readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
    inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})});
  expect(done.status).toBe('completed');
  expect((await db.query('SELECT result FROM tasks WHERE id=$1',[input.task_id])).rows[0].result.handoff.verdict).toBe('PASS');
  const candidate=await select([]);
  expect(candidate?.id).toBe(next);
  expect((await claimDispatchCandidate(db,candidate,'next-runner')).rows[0]?.id).toBe(next);
});

}
