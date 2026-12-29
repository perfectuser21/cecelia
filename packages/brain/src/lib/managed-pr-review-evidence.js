import {directorRequestOptions} from '../workflow-foundation/director.js';

export async function readReviewRoute(db,taskId) {
 const {rows}=await db.query(`SELECT t.payload,r.evidence->'director_model_selection' AS selection
  FROM tasks t JOIN work_routing_receipts r ON r.task_id=t.id AND r.id::text=t.payload->>'routing_receipt_id'
  WHERE t.id=$1 AND t.payload @> '{"director_request":true}'
   AND r.source='api' AND r.canonical_task_type='codex_dev' AND r.work_kind='coding_mutation'
   AND r.evidence#>>'{director_machine,task_id}'=t.id::text
   AND r.evidence#>>'{director_machine,request_hash}'=t.payload->>'director_request_hash'
   AND NOT EXISTS(SELECT 1 FROM work_routing_receipts n WHERE n.supersedes_receipt_id=r.id)
  FOR SHARE OF r`,[taskId]);
 const {payload,selection}=rows[0]??{};
 if(rows.length!==1||!selection||!directorRequestOptions(payload)
  ||!directorRequestOptions({...payload,director_request_options:selection})
  ||!['model','reasoning_effort','coding_task_type'].every(key=>typeof selection[key]==='string'&&selection[key]===payload[key]))return null;
 return {route_id:payload.routing_receipt_id,...selection};
}

const uuid=v=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v??'');
export function validOperatorReview(review,input,identity) {
 return Boolean(review&&Object.keys(review).sort().join(',')==='agent_path,base_sha,cwd_verified,depth,effort,head_sha,model,operator_verified,parent_thread_id,pr_number,repo,report_sha256,run_id,task_id,thread_id,turn_context_sha256,verdict,verifier'
  &&review.operator_verified===true&&review.cwd_verified===true&&review.task_id===input.task_id&&review.run_id===input.run_id
  &&review.repo===identity.repo&&review.pr_number===identity.pr_number&&review.head_sha===identity.head_sha&&review.base_sha===identity.main_sha
  &&uuid(review.thread_id)&&uuid(review.parent_thread_id)&&review.thread_id!==review.parent_thread_id
  &&Number.isSafeInteger(review.depth)&&review.depth>=1&&review.depth<=32
  &&typeof review.agent_path==='string'&&review.agent_path.startsWith('/root/')&&review.agent_path.length<=206
  &&!review.agent_path.includes('..')&&!/[\r\n\0]/.test(review.agent_path)
  &&typeof review.model==='string'&&Boolean(review.model.trim())&&review.model.length<=128&&['low','medium','high','xhigh'].includes(review.effort)
  &&typeof review.verifier==='string'&&Boolean(review.verifier.trim())&&review.verifier===review.verifier.trim()
  &&review.verifier.length<=128&&review.verifier!==input.claimer.trim()
  &&['PASS','PASS+NOTES'].includes(review.verdict)&&/^[a-f0-9]{64}$/.test(review.report_sha256??'')
  &&/^[a-f0-9]{64}$/.test(review.turn_context_sha256??''));
}
