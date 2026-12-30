import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {digest} from '../orchestrator/commander-decision.js';
import {check,lockHistoricalSource,sourceDigest} from './historical-delivery-source.js';
import {noRuntimeWriter} from './coding-slot-history.js';
import {identityFields} from './managed-coding-exit-identity.js';

const sha=z.string().regex(/^[a-f0-9]{40}$/);
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const positive=z.int().positive();
const time=z.iso.datetime();
const base={
 task_id:z.uuid(),run_id:z.uuid(),authority_id:z.uuid(),authority_claimer:z.string().min(1).max(128),
 authority_epoch:z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?[+-]\d\d(?::\d\d)?$/),
 scope_decision_id:z.uuid(),delivery_decision_id:z.uuid(),comment_id:positive,ci_run_id:positive,deploy_run_id:positive,
};
export const historicalRequest={
 prepare:z.strictObject(base),
 complete:z.strictObject({...base,proof_id:z.uuid(),receipt_id:z.uuid()}),
};
const logSchema=z.strictObject({
 mode:z.literal('historical_delivery'),task_id:z.uuid(),project_id:z.uuid(),proof_id:z.uuid(),proof_sha256:hash,
 pr_number:positive,head_sha:sha,merge_sha:sha,director_sha:sha,receipt_id:z.uuid(),delivered_at:time,
});
const grants=new WeakMap();
export function consumeHistoricalGrant(taskId,token,result) {
 const proof=grants.get(token);
 grants.delete(token);
 check(proof&&taskId===proof.task_id&&proof.result_sha256===digest(result));
 return proof;
}

function projection(event) {
 const {proof_sha256,...data}=event;
 check(proof_sha256===digest(data));
 const {source,github,request,proof_id,prepared_at}=data;
 check(github.deployed_sha===github.merge_sha&&Date.parse(github.merged_at)<=Date.parse(prepared_at));
 const {pr_number,pr_url,original_sha,head_sha,merge_sha,paths}=github;
 return {schema_version:'historical-delivery/v1',task_id:request.task_id,project_id:source.project_id,
  proof_id,proof_sha256,prepared_at,repo:source.identity.repo,pr_number,pr_url,original_sha,head_sha,merge_sha,paths,pending_criteria:[]};
}

function validateReceipt(event,row,receiptId) {
 const receipt=logSchema.parse(row),proof=projection(event);
 check(receipt.receipt_id===receiptId&&receipt.director_sha===event.version
  &&['project_id','task_id','proof_id','proof_sha256','pr_number','head_sha','merge_sha'].every(k=>receipt[k]===proof[k])
  &&Date.parse(receipt.delivered_at)>Date.parse(event.prepared_at)&&Date.parse(receipt.delivered_at)<=Date.now());
 return receipt;
}

function handoffFor(event) {
 return {schema_version:1,task_id:event.request.task_id,verdict:'PASS',done:event.source.criteria,next_steps:[],
  artifacts:{pr_urls:[event.github.pr_url]},created_at:event.prepared_at};
}

// 投影来自服务端审计。调用方上传的 result 无法单独生成回执。
export async function readHistoricalDelivery(db,task) {
 const {rows}=await db.query(`SELECT event_type,payload FROM task_events WHERE task_id=$1
   AND event_type IN ('historical_delivery_prepared','historical_delivery_completed')`,[task.id]);
 if(!rows.length&&!task.result?.historical_delivery)return null;
 const events=kind=>rows.filter(x=>x.event_type===kind).map(x=>x.payload);
 const prepared=events('historical_delivery_prepared'),finished=events('historical_delivery_completed');
 check(prepared.length===1);
 const event=prepared[0],proof=projection(event);
 check(proof.task_id===task.id&&proof.project_id===task.project_id&&event.source.source_sha256===sourceDigest(task)
  &&task.payload.current_run_id===event.request.run_id&&!task.result.ship_candidate&&!task.result.ship_terminal);
 if(task.status==='blocked'){
  check(!finished.length&&task.claimed_by===event.source.claimer&&task.blocked_reason==='managed_coding_worker_exited'
    &&Object.keys(task.result).join(',')==='coding_pathway_selection');
  return proof;
 }
 check(task.status==='completed'&&finished.length===1&&isDeepStrictEqual(task.result.handoff,handoffFor(event)));
 const receipt=validateReceipt(event,finished[0].receipt,finished[0].receipt_id);
 const delivery={...proof,receipt};
 check(isDeepStrictEqual(task.result.historical_delivery,delivery)&&finished[0].proof_sha256===event.proof_sha256
  &&finished[0].proof_id===proof.proof_id&&finished[0].invocation===event.invocation
  &&finished[0].authority_id===event.request.authority_id&&finished[0].actor===event.request.authority_claimer
  &&finished[0].run_id===event.request.run_id&&task.pr_url===proof.pr_url&&task.pr_status==='merged');
 return delivery;
}

async function transaction(pool,fn) {
 const db=await pool.connect();
 try{
  await db.query('BEGIN');
  const value=await fn(db);
  await db.query('COMMIT');
  return value;
 }catch(error){await db.query('ROLLBACK').catch(()=>{});throw error;}
 finally{db.release();}
}

async function snapshot(db,request) {
 const source=await lockHistoricalSource(db,request);
 const events=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='historical_delivery_prepared' FOR UPDATE",[request.task_id]);
 check(events.rowCount<=1);
 const prepared=events.rows[0]?.payload??null;
 if(prepared) {
  projection(prepared);
  check(isDeepStrictEqual(prepared.source,source)&&isDeepStrictEqual(prepared.request,request));
 }
 return {source,prepared};
}

async function verifyExit(pool,inspect,source) {
 const live=await inspect({pool,...source.identity,shippingRead:true});
 check(live?.schema_version==='fleet-coding-inspect/v1'&&live.status==='exited'&&live.exit_code===1
   &&(live.signal??null)===source.signal&&identityFields.every(k=>source.identity[k]===live[k]));
}

async function finish(db,event,receipt) {
 const {request,source}=event,{task_id,authority_id,run_id}=request;
 const historical_delivery={...projection(event),receipt};
 const result={historical_delivery,handoff:handoffFor(event)};
 const token={};
 grants.set(token,{task_id,run_id,authority_id,authority_epoch:request.authority_epoch,actor:request.authority_claimer,
   epoch:source.epoch,claimer:source.claimer,result_sha256:digest(result),proof_sha256:event.proof_sha256});
 const {finalizeTask}=await import('./task-terminal.js');
 const update=await finalizeTask(db,task_id,'completed',{onlyIfStatus:'blocked',relay:false,historicalGrant:token,
  set:{blocked_reason:null,blocked_at:null,blocked_detail:null,error_message:null,pr_url:event.github.pr_url,
   pr_status:'merged',pr_merged_at:event.github.merged_at},mergeResult:result,returning:['result']});
 check(update.rowCount===1&&isDeepStrictEqual(update.task.result.historical_delivery,historical_delivery));
 await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'historical_delivery_completed',$2)",
  [task_id,{actor:request.authority_claimer,authority_id,run_id,proof_id:event.proof_id,proof_sha256:event.proof_sha256,
    invocation:event.invocation,receipt_id:receipt.receipt_id,receipt}]);
 return {status:'completed',historical_delivery};
}

export async function historicalDelivery(pool,phase,input,options={}) {
 const {proof_id,receipt_id,...request}=historicalRequest[phase].parse(input);
 const {task_id,run_id}=request;
 const initial=await transaction(pool,db=>snapshot(db,request));
 const {source,prepared}=initial;
 if(phase==='complete')check(prepared&&proof_id===prepared.proof_id);
 const owners=options.readOwners??(await import('./slot-ownership-count.js')).runtimeOwners;
 const inspect=options.inspect??(await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
 const before=await owners();
 check(before.ok&&noRuntimeWriter(before,before,task_id,run_id));
 await verifyExit(pool,inspect,source);
 const verifyGithub=options.verifyGithub??(await import('./historical-github.js')).verifyHistoricalGithub;
 const github=await verifyGithub(source.github);
 const observe=options.observe??(await import('./director-delivery.js')).readCurrent;
 const {version,invocation,events}=await observe(task_id);
 check(sha.safeParse(version).success&&/^[a-f0-9]{32}$/.test(invocation));
 if(prepared)check(prepared.version===version&&prepared.invocation===invocation&&isDeepStrictEqual(prepared.github,github));
 let receipt;
 if(phase==='complete'){
  const matches=events.filter(e=>e.receipt_id===receipt_id);
  check(matches.length===1);
  receipt=validateReceipt(prepared,matches[0],receipt_id);
 }
 await verifyExit(pool,inspect,source);
 const after=await owners();
 check(after.ok&&noRuntimeWriter(before,after,task_id,run_id));
 const result=await transaction(pool,async db=>{
  check(isDeepStrictEqual(initial,await snapshot(db,request)));
  if(receipt)return finish(db,prepared,receipt);
  if(prepared)return {status:'prepared',historical_delivery:projection(prepared)};
  const data={request,source,github,version,invocation,proof_id:randomUUID(),prepared_at:new Date().toISOString()};
  const event={...data,proof_sha256:digest(data)};
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'historical_delivery_prepared',$2)",[task_id,event]);
  return {status:'prepared',historical_delivery:projection(event)};
 });
 if(result.status==='completed'){
  const notify=options.terminalHook??(await import('./task-terminal.js')).afterTerminalTransition;
  await notify(pool,task_id,'completed',{sessionId:'historical-delivery'});
 }
 return result;
}
