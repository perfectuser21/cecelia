import express from 'express';
import request from 'supertest';
import { expect } from 'vitest';

export async function checkStatusMachineLock({pool,f,run,remote,setLive}) {
 const taskId=f.input.task_id,identity={task_id:taskId,run_id:run,machine_id:'us-mac-m4',account_id:'team1',repo:remote.repo,branch:remote.branch};
 const {directory}=await import('../../execution-directory/directory.js');
 const snapshot=await directory.refresh({pool});
 expect(snapshot.nodes.some(n=>n.canonical_id===identity.machine_id&&n.grants.some(g=>g.account_id==='team1'&&g.state==='active'))).toBe(true);
 const {inspectManagedCodingRun}=await import('../../execution-directory/coding-worker.js');setLive(true);
 expect((await inspectManagedCodingRun({pool,...identity})).status).toBe('running');
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');const app=express();registerTaskReadRoutes(app,pool);
 const {lockManagedPrOriginal}=await import('../../lib/managed-pr-merge.js');
 const {lockResearchAuthority}=await import('../../lib/no-change-review.js');
 const {MACHINE_CAPACITY_LOCK_SQL}=await import('../../orchestrator/attempt-machine-capacity.js');
 for (const change of ['unchanged','reclaimed','stopped']) {
  const lock=await pool.connect();
  let released=false;
  try {
   await lock.query('BEGIN');
   await lock.query(MACHINE_CAPACITY_LOCK_SQL,[identity.machine_id]);
   if(change==='reclaimed')await lock.query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1",[taskId]);
   if(change==='stopped')await lock.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'stop_requested')",[taskId]);
   // 在首轮真实探针回滚后释放机器锁，同时提交认领变化。
   const probePool={query:pool.query.bind(pool),connect:async()=>{
    const client=await pool.connect();
    return {release:()=>client.release(),query:async(sql,...args)=>{
     const result=await client.query(sql,...args);
     if(sql==='ROLLBACK'&&!released){await lock.query('COMMIT');released=true;}
     return result;
    }};
   }};
   const read=express();registerTaskReadRoutes(read,probePool);
   const response=await request(read).get('/'+taskId);
   expect(released).toBe(true);
   expect(response.status).toBe(200);
   const expected={unchanged:'observed_running',reclaimed:'unconfirmed',stopped:'blocked'};
   expect(response.body.managed_delivery.execution_authority.state).toBe(expected[change]);
  } finally {
   if(!released)await lock.query('ROLLBACK');
   lock.release();
   if(change==='reclaimed')await pool.query('UPDATE tasks SET claimed_at=$2 WHERE id=$1',[taskId,f.input.claim_epoch]);
   if(change==='stopped')await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='stop_requested'",[taskId]);
  }
 }
 const holder=await pool.connect();let sleep,timer,ordinary,ordinarySettled=false;
 try {
  await holder.query('BEGIN');
  await lockResearchAuthority(holder,f.input);
  await lockManagedPrOriginal(holder,{task_id:taskId,run_id:run,claimer:f.input.claimer,claim_epoch:f.input.claim_epoch});
  await holder.query(MACHINE_CAPACITY_LOCK_SQL,[identity.machine_id]);
  sleep=holder.query('SELECT pg_sleep(20)');
  const response=await Promise.race([request(app).get('/'+taskId).then(r=>r),
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('status blocked behind machine capacity lock')),5000);})]);
  expect(response.status).toBe(200);
  expect(response.body.managed_delivery).toMatchObject({state:'unconfirmed',worker_status:'unconfirmed',execution_authority:{state:'unconfirmed'}});
  const lock=await pool.query("SELECT pg_try_advisory_xact_lock(hashtextextended('harness_attempt_machine:' || $1::text,0)) AS acquired",[identity.machine_id]);
  expect(lock.rows[0].acquired).toBe(false);
  ordinary=inspectManagedCodingRun({pool,...identity}).finally(()=>{ordinarySettled=true;});
  await new Promise(resolve=>setTimeout(resolve,100));expect(ordinarySettled).toBe(false);
 } finally {clearTimeout(timer);if(sleep)await sleep;await holder.query('ROLLBACK');holder.release();}
 expect((await ordinary).status).toBe('running');
 await directory.refresh({pool});
 await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'stop_requested')",[taskId]);
 const stopped=await pool.connect();
 try {
  await stopped.query('BEGIN');await lockResearchAuthority(stopped,f.input);await lockManagedPrOriginal(stopped,{task_id:taskId,run_id:run,claimer:f.input.claimer,claim_epoch:f.input.claim_epoch});
  await stopped.query(MACHINE_CAPACITY_LOCK_SQL,[identity.machine_id]);
  const response=await request(app).get('/'+taskId);
  expect(response.body.managed_delivery).toMatchObject({state:'needs_attention',reason:'STOP_REQUESTED',execution_authority:{state:'blocked'}});
 } finally {await stopped.query('ROLLBACK');stopped.release();await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='stop_requested'",[taskId]);}
}
