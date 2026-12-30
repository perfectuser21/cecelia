import express from 'express';
import {once} from 'node:events';
import {expect,vi} from 'vitest';
import * as github from '../../lib/task-completion-pr.js';
import * as reader from '../../lib/director-machine-read.js';
import {readPrivateResult} from '../../../../mcp-readonly/src/director-management.js';
import {registerTaskReadRoutes} from '../../routes/task-read-routes.js';
import {verifyDirectorDelivery} from '../../lib/director-delivery.js';
import {machineAuthority} from '../../lib/director-machine-authority.js';
import {directorMachineScope} from '../../workflow-foundation/director.js';
import {decisions} from './director-machine-cases.js';

export async function seedMachineResult(pool,request,grant,scope,id) {
 await pool.query(`ALTER TABLE tasks ADD COLUMN trigger_source text DEFAULT 'manual';
  CREATE TABLE decisions(id uuid,author text,made_by text,topic text,decision text,reason text,status text,superseded_by uuid)`);
 for(const {id,author,topic,decision,reason} of decisions) {
  await pool.query("INSERT INTO decisions VALUES($1,$2,'user',$3,$4,$5,'active',NULL)",[id,author,topic,decision,reason]);
 }
 const frozen=await directorMachineScope(pool,request,grant,scope);
 expect(frozen).toMatchObject({decision_id:decisions[0].id});
 return {...frozen,task_id:id};
}

export async function withMachineResult(pool,task,pr,reconcile,expectedReads=1) {
 const {id,area_id,project_id}=task;
 expect(await machineAuthority(pool,task)).toMatchObject({task_id:id});
 const {rows:projects}=await pool.query('SELECT id,area_id FROM projects WHERE id=$1',[project_id]);
 expect(projects).toEqual([{id:project_id,area_id}]);
 const [project]=projects;
 const app=express(),router=express.Router();
 registerTaskReadRoutes(router,pool);
 app.use('/tasks',router);
 app.get('/projects/:id',(req,res)=>req.params.id===project.id?res.json(project):res.sendStatus(404));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const local='http://127.0.0.1:'+server.address().port+'/';
 const original=globalThis.fetch,base='http://127.0.0.1:5221/api/brain/';
 const version=pr.mergeCommit.oid,read=reader.readMachineResult;
 const verify=(row,merge,options)=>verifyDirectorDelivery(row,merge,{...options,changes:async()=>true,
  observe:async()=>({version,invocation:'e'.repeat(32),events:[]})});
 const remote=vi.spyOn(github,'readCompletionPr').mockResolvedValue(pr);
 const host=vi.spyOn(reader,'readMachineResult').mockImplementation((row,merge,runtime)=>
  read(row,merge,runtime,{uid:process.getuid()||1001,env:{ENV_REGION:'us',GIT_SHA:version},changed:()=>false,
   call:(_,payload)=>readPrivateResult(payload,{DIRECTOR_MANAGEMENT_READS:'1',DIRECTOR_AREA_ID:area_id})}));
 const reads=[];
 globalThis.fetch=async(url,options)=>{
  if(typeof url!=='string'||!url.startsWith(base))return original(url,options);
  const path=url.slice(base.length);
  if(path.startsWith('tasks/'))reads.push(path);
  return original(local+path,options);
 };
 try {
  const detail=await original(local+'tasks/'+id);
  expect((await detail.json()).managed_delivery.execution_authority).toMatchObject({
   state:'observed_running',run_id:task.payload.current_run_id,claimer:task.claimed_by});
  const request={name:'get_task_result',arguments:{task_id:id,project_id}};
  const env={DIRECTOR_MANAGEMENT_READS:'1',DIRECTOR_AREA_ID:area_id};
  const consume=(args,completion)=>readPrivateResult({request:{...request,arguments:args},completion},env);
  expect((await original(local+'projects/'+area_id)).status).toBe(404);
  await expect(consume({task_id:id,project_id:area_id},{})).rejects.toThrow();
  await expect(consume({project_id},{})).rejects.toThrow();
  await expect(consume(request.arguments,null)).rejects.toThrow();
  remote.mockResolvedValueOnce({...pr,headRefOid:null});
  const missing=await original(local+'tasks/'+id+'?director_project='+project_id);
  expect((await missing.json()).director_merge).toBeNull();
  const result=await reconcile(verify);
  expect(reads).toEqual(Array(expectedReads).fill('tasks/'+id+'?director_project='+project_id));
  expect(result).toMatchObject({status:'released',delivery:{status:'completed'}});
  const {rows}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='director_machine_consumed'",[id]);
  expect(rows).toEqual([{payload:expect.objectContaining({mode:'machine_consumer',user_read:false,task_id:id,merge_sha:version})}]);
 } finally {
  globalThis.fetch=original;remote.mockRestore();host.mockRestore();
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
 }
}
