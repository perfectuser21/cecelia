import { randomUUID,createHash } from 'node:crypto';
import { digest } from '../../orchestrator/commander-decision.js';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

export async function seedNoChange(pool){
 const task_id=randomUUID(),run_id=randomUUID(),authority_id=randomUUID(),route=randomUUID(),ar=randomUUID(),area=randomUUID(),project=randomUUID(),request_id=randomUUID();
 const title='检查重复执行',description='核查运行。无剩余问题则据实回报，不造改动。',base='a'.repeat(40),main='b'.repeat(40),claimer='original-worker';
 const selection=codingReceipt(task_id).coding_pathway_selection;selection.actor=claimer;
 const scope={status:'serial',map_node:'F1'},request={kind:'coding',area_id:area,project_id:project,request_id,title,goal:description,depends_on:[]};
 const p={orchestrator:'codex-bridge',executor:'codex',work_kind:'coding_mutation',repo:'cecelia',director_request:true,director_request_id:request_id,director_request_hash:digest(request),depends_on:[],director_coding_scope:scope,
  routing_receipt_id:route,branch:'cp-no-change',base_sha:base,base_repo:'perfectuser21/cecelia',current_run_id:run_id};
 const result={coding_pathway_selection:selection,ci_duplicate_investigation:{verdict:'no_remaining_duplicate_execution'}};
 const row=(await pool.query(`INSERT INTO tasks(id,title,description,area_id,project_id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result,blocked_reason)
  VALUES($1,$2,$3,$4,$5,'codex_dev','blocked','external-worker',$6,now()-interval '10 minutes',$7,$8,'managed_coding_worker_exited') RETURNING claimed_at::text AS epoch`,
 [task_id,title,description,area,project,claimer,p,result])).rows[0];
 const authority=(await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
  VALUES($1,'research','in_progress','headed-session','independent-operator',now(),$2,'{}') RETURNING claimed_at::text AS epoch`,
 [authority_id,{routing_receipt_id:ar,headed_manual:'true',work_kind:'coding_review'}])).rows[0];
 await pool.query(`INSERT INTO work_routing_receipts(id,task_id,source,source_id,canonical_task_type,work_kind,orchestrator,repo,evidence) VALUES
 ($1,$2,'api',$3,'codex_dev','coding_mutation','codex-bridge','cecelia',$4),
 ($5,$6,'api','independent','research','coding_review','headed-session',NULL,'{}')`,
 [route,task_id,`director:${area}:${project}:${request_id}`,{branch:p.branch,base_sha:base,director_coding_scope:scope,director_machine:{request_hash:p.director_request_hash,task_id,request_id,area_id:area,project_id:project}},ar,authority_id]);
 const identity={task_id,run_id,repo:p.base_repo,branch:p.branch,machine_id:'us-mac-m4',account_id:'team1'};
 const exit={...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null,claimed_by:claimer,claimed_at:row.epoch,retry_safe:false,observed_at:new Date().toISOString()};
 await pool.query(`INSERT INTO task_runs(task_id,run_id,status,started_at,ended_at,error_message,context,result)
 VALUES($1,$2,'failed',now()-interval '9 minutes',now()-interval '8 minutes','managed_coding_worker_exited',$3,$4)`,
 [task_id,run_id,{coding_launch:{...identity,schema_version:'fleet-coding-start/v1',status:'accepted'}},{exit_code:1,managed_coding_exit:exit}]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[task_id,exit]);
 const report={schema_version:'pstack-no-change-review/v1',task_id,run_id,repo:p.base_repo,original_base:base,baseline_sha:main,
  request_hash:p.director_request_hash,verifier:'external-independent',verdict:'PASS',no_code_change:true,pending_criteria:[],
  original_request:description,approved_by:'independent-operator',
  authorization_review:{decision:'allowed',rationale:'原请求明确允许无剩余问题时据实回报',original_request_sha256:createHash('sha256').update(description).digest('hex')},
  core_verification:{conclusion:'no_remaining_issue',verifier:'external-independent',evidence:'独立调查',evidence_sha256:'e'.repeat(64)},
  applicable_checks_complete:true,applicable_checks:[{verifier:'external-independent',command:'npm test',result:'PASS',evidence:'测试记录',evidence_sha256:'f'.repeat(64)}],
  workspace_inspection:{actor:'independent-operator',repo:p.base_repo,branch:p.branch,head:base,clean:true,path:'/isolated/worktree',evidence:'工作区检查',evidence_sha256:'c'.repeat(64)},
  evidence_review:{actor:'independent-operator',result:'PASS',method:'sha256',entries:[
    {ref:'独立调查',sha256:'e'.repeat(64),verified:true},{ref:'测试记录',sha256:'f'.repeat(64),verified:true},
    {ref:'实际验证记录',sha256:'d'.repeat(64),verified:true},{ref:'工作区检查',sha256:'c'.repeat(64),verified:true}]},criteria:selection.acceptance.map(criterion=>({criterion,outcome:'pass',evidence:'实际验证记录',reason:'已核验',evidence_sha256:'d'.repeat(64)}))};
 return {input:{task_id,run_id,claimer,claim_epoch:row.epoch,authority_id,authority_epoch:authority.epoch,authority_claimer:'independent-operator',report:JSON.stringify(report)},main,identity};
}
