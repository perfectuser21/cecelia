import {createHash} from 'node:crypto';

import {readCodingSelection} from './coding-pathway-completion.js';
import {verifiedDirectorManagedExit} from './director-managed-exit-read.js';
import {isDeepStrictEqual} from 'node:util';
import {assertDispatchRoutingReceipt,readLatestDispatchRoutingReceipt} from './dispatch-receipt-authority.js';
import {digest} from '../orchestrator/commander-decision.js';
import {launchIdentity} from './managed-coding-exit-identity.js';

export function check(value) {
 if(!value)throw Error('historical_delivery_unconfirmed');
}
const repo='perfectuser21/cecelia';
const sha=/^[a-f0-9]{40}$/;
const stops=['stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'];

async function decisions(db,input) {
 const {scopeDigest,deliveryDigest}=await import('./historical-decision-pins.js');
 const ids=[input.scope_decision_id,input.delivery_decision_id];
 const {rows}=await db.query(`SELECT id,topic,decision,reason FROM decisions
  WHERE id=ANY($1::uuid[]) AND made_by='user' AND author='user' AND status='active' AND superseded_by IS NULL
  ORDER BY id FOR SHARE`,[ids]);
 check(rows.length===2);
 const texts=ids.map((id,index)=>{
  const row=rows.find(d=>d.id===id);
  check(row&&[row.topic,row.decision,row.reason].every(v=>typeof v==='string'));
  check(createHash('sha256').update([row.topic,row.decision,row.reason].join('\n')).digest('hex')===[scopeDigest,deliveryDigest][index]);
  return row.decision;
 });
 const [scope,closure]=texts;
 const bindings=texts.map(text=>/仅原单 ([a-f0-9-]{36})，([a-z0-9-]+\/[a-z0-9-]+) #([1-9]\d*)，/.exec(text));
 const pr_number=Number(bindings[0]?.[3]);
 check(Number.isSafeInteger(pr_number)&&bindings.every(b=>b&&b[1]===input.task_id&&b[2]===repo&&Number(b[3])===pr_number));
 check(closure.includes('按 '+ids[0]+' 已授权范围')&&closure.includes('7 文件'));
 const original_sha=/原候选 ([a-f0-9]{40})。/.exec(scope)?.[1];
 const paths=/限定 ([^。]+)。/.exec(scope)?.[1].split('、').sort();
 check(original_sha&&paths?.length===7&&new Set(paths).size===7);
 return {pr_number,original_sha,paths};
}

async function routeFor(db,task) {
 const r=await readLatestDispatchRoutingReceipt(db,task,{lock:true});
 assertDispatchRoutingReceipt(task,r);
 check(r.source==='api'&&r.map_scope_validation_version==='active-business-node-v1'
   &&r.change_kind==='capability_change'&&r.evidence?.branch===task.payload.branch);
 return r;
}

async function noConflicts(db,ids,run) {
 const {rows:[state]}=await db.query(`SELECT
   EXISTS(SELECT FROM task_leases WHERE task_id=ANY($1::uuid[]))
   OR EXISTS(SELECT FROM projection_commands WHERE entity_type='tasks' AND entity_id=ANY($1::uuid[]) AND command_type='cancel_requested')
   OR EXISTS(SELECT FROM task_events WHERE task_id=ANY($1::uuid[]) AND event_type=ANY($2::text[]))
   OR EXISTS(SELECT FROM task_events WHERE task_id=$3 AND event_type IN
     ('managed_pr_merge_reserved','managed_pr_update_reserved','managed_workspace_resume_reserved',
      'managed_pr_candidate_recorded','managed_initial_pr_archived','verified_merge_reconciled','historical_delivery_completed'))
   OR EXISTS(SELECT FROM task_dependencies WHERE from_task_id=ANY($1::uuid[]) AND edge_type='hard' AND status='pending')
   OR EXISTS(SELECT FROM harness_gap_dependencies WHERE source_task_id=ANY($1::uuid[]) AND status='pending')
   OR EXISTS(SELECT FROM harness_gaps WHERE source_task_id=ANY($1::uuid[]) AND status IS DISTINCT FROM 'resolved')
   OR EXISTS(SELECT FROM callback_queue WHERE (task_id=ANY($1::uuid[]) OR run_id=$4) AND processed_at IS NULL)
   OR EXISTS(SELECT FROM device_locks WHERE locked_by=ANY($5::text[]))
   OR EXISTS(SELECT FROM capacity_reservations WHERE task_id=ANY($1::uuid[]) AND status IS DISTINCT FROM 'released')
   OR EXISTS(SELECT FROM headed_task_takeovers WHERE task_id=ANY($1::uuid[]))
   OR EXISTS(SELECT FROM kernel_controller_sessions WHERE task_id=ANY($1::uuid[]) AND status='active')
   OR EXISTS(SELECT FROM initiative_runs WHERE current_task_id=ANY($1::uuid[]) AND (phase IN ('done','failed')) IS NOT TRUE)
   OR EXISTS(SELECT FROM task_runs WHERE task_id=$6 AND (ended_at IS NULL OR status NOT IN ('success','failed','timeout','cancelled')))
   AS conflict`,[ids,stops,ids[0],run,ids,ids[1]]);
 check(state.conflict===false);
}

export function sourceDigest(task) {
 return digest({id:task.id,project_id:task.project_id,area_id:task.area_id,title:task.title,description:task.description,
  payload:task.payload,selection:task.result?.coding_pathway_selection});
}

// 两个短事务均锁定项目原单、办理单、派工依据和不可替代的退出审计。
export async function lockHistoricalSource(db,input) {
 const ids=[input.task_id,input.authority_id];
 for(const id of [...ids].sort()) {
  const gate=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS held",[id]);
  check(gate.rows[0]?.held);
 }
 const grant=await decisions(db,input);
 const {rows}=await db.query(`SELECT *,claimed_at::text AS epoch FROM tasks WHERE id=ANY($1::uuid[])
  AND NOT(payload ?| $2::text[]) AND completed_at IS NULL AND blocked_until IS NULL ORDER BY id FOR UPDATE`,[ids,stops]);
 check(rows.length===2);
 const [task,authority]=ids.map(id=>rows.find(r=>r.id===id)),p=task.payload,a=authority.payload;
 check(task.project_id&&authority.project_id===task.project_id&&authority.task_type==='dev'
   &&authority.status==='in_progress'&&authority.executor_kind==='headed-session'&&authority.blocked_reason===null
   &&authority.claimed_by==='interactive-dev-skill'&&authority.claimed_by===input.authority_claimer&&authority.claimed_by!==task.claimed_by
   &&authority.epoch===input.authority_epoch&&String(a.headed_manual)==='true'
   &&a.orchestrator==='headed-session'&&a.work_kind==='coding_mutation'&&a.repo==='cecelia'&&a.branch&&!a.current_run_id);
 const authorityRoute=await routeFor(db,authority);
 check(authorityRoute.pipeline==='headed_development');
 check(task.status==='blocked'&&task.blocked_reason==='managed_coding_worker_exited'&&task.blocked_detail===null
   &&task.pr_url===null&&task.pr_status===null&&task.pr_merged_at===null&&p.director_request===true
   &&!Object.hasOwn(p,'director_read_policy')&&p.current_run_id===input.run_id&&p.base_repo===repo
   &&p.repo==='cecelia'&&p.work_kind==='coding_mutation'&&p.orchestrator==='codex-bridge'&&sha.test(p.base_sha)
   &&Object.keys(task.result??{}).join(',')==='coding_pathway_selection');
 const selection=readCodingSelection(task.result.coding_pathway_selection);
 check(selection&&selection.actor===task.claimed_by);
 const route=await routeFor(db,task);
 // 原派工只有串行范围。七个文件的历史核对权来自两项决定，不产生代码写入权。
 const scope={gap:'request_binding_missing',status:'serial',map_node:'F1',resolver:'director-exact-scope-v1'};
 const model={model:'gpt-6.1-terra',reasoning_effort:'medium',coding_task_type:'general'};
 check(route.evidence.base_sha===p.base_sha&&isDeepStrictEqual(p.director_coding_scope,scope)
  &&isDeepStrictEqual(route.evidence.director_coding_scope,scope)&&isDeepStrictEqual(route.map_scope,['F1'])
  &&isDeepStrictEqual(p.map_scope,route.map_scope)&&isDeepStrictEqual(route.evidence.director_model_selection,model)
  &&isDeepStrictEqual(p.director_request_options,{})&&p.executor==='codex'&&Array.isArray(p.depends_on)
  &&task.area_id&&p.director_request_id&&route.source_id===`director:${task.area_id}:${task.project_id}:${p.director_request_id}`
  &&p.director_request_hash===digest({kind:'coding',area_id:task.area_id,project_id:task.project_id,
     request_id:p.director_request_id,title:task.title,goal:task.description,depends_on:p.depends_on}));
 check((await db.query('SELECT 1 FROM projects WHERE id=$1 AND area_id=$2 FOR SHARE',[task.project_id,task.area_id])).rowCount===1);
 await noConflicts(db,ids,input.run_id);
 const runs=await db.query('SELECT * FROM task_runs WHERE task_id=$1 FOR UPDATE',[task.id]);
 const exits=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' FOR UPDATE",[task.id]);
 check(runs.rowCount===1&&exits.rowCount===1);
 const run=runs.rows[0],launch=run.context?.coding_launch;
 const identity=launchIdentity(task,input.run_id,launch);
 const exit=await verifiedDirectorManagedExit(db,task,task.project_id);
 check(identity&&launch.status==='accepted'&&exit?.state==='verified_exited'&&exit.exit_code===1&&!exit.candidate_registered);
 const github={...grant,branch:p.branch,base_sha:p.base_sha,comment_id:input.comment_id,ci_run_id:input.ci_run_id,deploy_run_id:input.deploy_run_id};
 return {github,identity,signal:exit.signal,project_id:task.project_id,epoch:task.epoch,claimer:task.claimed_by,criteria:selection.acceptance,
   route_id:route.id,authority_route_id:authorityRoute.id,source_sha256:sourceDigest(task),
   snapshot_sha256:digest(JSON.parse(JSON.stringify({run,route,authorityRoute,blocked_at:task.blocked_at,error_message:task.error_message,authority:a})))};
}
