import { createHash } from 'node:crypto';
import { internalServiceHeaders } from '../lib/internal-service-auth.js';

// 远端回执只结束自己的子运行。父流程仍按任务、运行和终态三方读回判定，禁止在回调异常后重派。
export function studioSubmitter(db,task,envelope,{submit,fetchFn=globalThis.fetch}={}) {
  const inputSet=createHash('sha256').update(task.payload.invocation.request_key).digest('hex');
  return async (child,context)=>{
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
}
