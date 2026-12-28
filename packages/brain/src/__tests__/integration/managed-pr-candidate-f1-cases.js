import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';

export async function checkRealF1Candidate({pool,f,run,remote,version,setLive}) {
 const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');
 const app=express();app.use(express.json());registerTaskStatusRoutes(app);
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:run,
  repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,pr_state:'OPEN',merged:false};
 const patch=()=>request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:candidate}});
 const positive=await patch();expect(positive.status,JSON.stringify(positive.body)).toBe(200);
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
 const actual=express.Router();registerTaskReadRoutes(actual,pool,{managedPrShippingOptions:{readCi:async()=>({strict:true,required_checks:['源码保底通过']})}});app.use('/actual',actual);
 const readiness=prefix=>request(app).get(`/${prefix}/${f.input.task_id}/managed-pr-shipping-readiness`).query({run_id:run});
 expect((await readiness('actual')).status).toBe(409); // No independent evidence is not an approval.
 const fakeGate=()=>()=>async(req,res)=>res.status(200).json({verdict:'pass',task_id:req.query.task_id,head:req.query.head});
 const isolated=express.Router();registerTaskReadRoutes(isolated,pool,{managedPrShippingOptions:{handlerFactory:fakeGate,readCi:async()=>({strict:true,required_checks:['源码保底通过']})}});app.use('/isolated',isolated);
 const ready=await readiness('isolated');expect(ready.status,JSON.stringify(ready.body)).toBe(200);
 expect(ready.body).toMatchObject({schema_version:'managed-pr-shipping-readiness/v1',task_id:f.input.task_id,run_id:run,head_sha:remote.head,main_sha:remote.main});
 setLive(false);expect((await patch()).status).toBe(409);expect((await readiness('isolated')).status).toBe(409);setLive(true);
 await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()+interval '1 hour')",[f.input.task_id,f.input.claimer,f.input.claim_epoch]);
 expect((await patch()).status).toBe(200);
 await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
 expect((await patch()).status).toBe(409);
 await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
 const other=randomUUID();await pool.query("INSERT INTO task_runs(task_id,run_id,status,context) VALUES($1,$2,'running','{}')",[f.input.task_id,other]);
 expect((await patch()).status).toBe(409);await pool.query('DELETE FROM task_runs WHERE run_id=$1',[other]);
 const {recordProjectionCommand}=await import('../../projection/commands.js');
 await recordProjectionCommand(pool,{target:'notion',externalId:`stop-${run}`,entityId:f.input.task_id,commandType:'cancel_requested'});
 expect((await patch()).status).toBe(409);
 expect((await readiness('isolated')).status).toBe(409);
 await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[f.input.task_id]);
 await pool.query('DELETE FROM task_leases WHERE task_id=$1',[f.input.task_id]);
 await pool.query("UPDATE tasks SET result=result-'ship_candidate' WHERE id=$1",[f.input.task_id]);
}

export async function checkSlowF1Candidate({pool,f,run,remote,setDelay,setLive}) {
 const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');const app=express();app.use(express.json());registerTaskStatusRoutes(app);
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:run,
  repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,pr_state:'OPEN',merged:false,facts:['slow-candidate-fixture']};
 const count=async()=>(await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded'",[f.input.task_id])).rows[0].n;
 const initial=await count();
 const send=()=>request(app).patch(`/tasks/${f.input.task_id}`).timeout({response:5000}).send({result:{ship_candidate:candidate}}).then(()=>false,()=>true);
 setDelay(5500);expect(await send()).toBe(true);setLive(false);await pool.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[f.input.task_id]);
 expect(await count()).toBe(initial);
 expect((await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result.ship_candidate).toBeUndefined();
 setLive(true);setDelay(5500);expect(await send()).toBe(true);await pool.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[f.input.task_id]);
 expect(await count()).toBe(initial+1);
 const {readManagedPrCandidateCapability}=await import('../../lib/managed-pr-candidate-write.js');
 expect((await readManagedPrCandidateCapability(pool,f.input.task_id,run)).candidate.head_sha).toBe(candidate.head_sha);
 await pool.query("UPDATE tasks SET result=result-'ship_candidate' WHERE id=$1",[f.input.task_id]);
}
