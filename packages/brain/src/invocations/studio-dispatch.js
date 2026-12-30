import { createHash } from 'node:crypto';
import { studioWorkResult } from './studio-work.js';
import { internalServiceHeaders } from '../lib/internal-service-auth.js';

// 远端回执只结束自己的子运行。父流程仍按任务、运行和终态三方读回判定，禁止在回调异常后重派。
export function studioSubmitter(db,task,envelope,{submit,fetchFn=globalThis.fetch}={}) {
  const inputSet=createHash('sha256').update(task.payload.invocation.request_key).digest('hex');
  let originalDigest;
  const submitActivity=async (child,context)=>{
    const {task_id,run_id}=child;
    const start=submit??(await import('./studio.js')).submitStudioActivity;
    let outcome;
    try {
      outcome=await start(child,envelope,{...context,inputSet});
    } catch(error) {
      if(error.executionStopped!==true)throw error;
      outcome=null;
    }
    if(outcome){
      await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'invocation_native_receipt',$2::jsonb)",
        [task_id,JSON.stringify({actor:'native-agent',parent_task_id:task.id,release_id:envelope.release_id,...outcome.receipt})]);
    }
    const body={task_id,run_id,status:outcome?'AI Done':'AI Failed',
      result:{result:outcome?.text??'studio_activity_execution_failed'}};
    const response=await fetchFn(`${process.env.BRAIN_URL||'http://localhost:5221'}/api/brain/execution-callback`,{
      method:'POST',headers:internalServiceHeaders({'Content-Type':'application/json'}),
      body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error('studio_child_callback_unconfirmed');
  };
  submitActivity.readEvidence=async(child,context)=>{
    const {task_id,run_id,result}=child;
    const {rows}=await db.query(`SELECT payload FROM task_events current_receipt
      WHERE task_id=$1 AND event_type='invocation_native_receipt' AND payload->>'run_id'=$2
      AND NOT EXISTS (
        SELECT 1 FROM tasks t JOIN task_events prior ON prior.task_id=t.id
        WHERE t.parent_task_id=$3 AND prior.event_type='invocation_native_receipt'
        AND (prior.payload->>'management_inputs_sha256') IS DISTINCT FROM (current_receipt.payload->>'management_inputs_sha256')
      ) LIMIT 2`,[task_id,run_id,task.id]);
    const proof=rows[0]?.payload;
    if(rows.length!==1||proof?.actor!=='native-agent'||proof.task_id!==task_id||proof.run_id!==run_id
      ||proof.parent_task_id!==task.id||proof.release_id!==envelope.release_id||proof.input_set!==inputSet
      ||proof.status!=='completed'||proof.execution_stopped!==true||typeof result!=='string'
      ||proof.output_sha256!==createHash('sha256').update(result).digest('hex')
      ||(originalDigest&&proof.management_inputs_sha256!==originalDigest)
      ||!/^[0-9a-f]{64}$/.test(proof.management_inputs_sha256))throw Error('studio_evidence_unconfirmed');
    originalDigest=proof.management_inputs_sha256;
    const {machine_id,access,actual_cli_model,revision,management_inputs_sha256,output_sha256,commands}=proof;
    const observation={task_id,run_id,machine_id,access,actual_cli_model,revision,management_inputs_sha256,output_sha256,commands,input_set:inputSet};
    if(!context)return observation;
    return {task_id,run_id,observation,result:studioWorkResult(child,context,proof)};
  };
  return submitActivity;
}
