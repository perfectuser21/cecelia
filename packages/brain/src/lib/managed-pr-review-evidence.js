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
