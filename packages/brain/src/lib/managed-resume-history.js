import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { isDeepStrictEqual } from 'node:util';
import { identityFields, launchIdentity } from './managed-coding-exit-identity.js';
import { verifyReport } from './managed-resume-report.js';

const deny = () => { throw Object.assign(Error('MANAGED_RESUME_UNCONFIRMED'), {code:'MANAGED_RESUME_UNCONFIRMED'}); };

// 旧运行的认领身份来自其退出记录，不能借用当前任务的认领身份。
export async function readResumeHistory(db, task, currentRun, {allowWorkspaceChain=false}={}) {
  const runs=await db.query(`SELECT r.run_id,r.status,r.started_at::text AS started_at,r.ended_at::text AS ended_at,r.error_message,r.context,r.result,
      ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')",{historical:true})} AS workspace_resume_inspect
    FROM task_runs r JOIN tasks t ON t.id=r.task_id WHERE r.task_id=$1 ORDER BY r.started_at,r.run_id FOR UPDATE OF r`,[task.id]);
  const events=await db.query(`SELECT event_type,payload FROM task_events WHERE task_id=$1
    AND event_type IN ('managed_coding_exit_reconciled','managed_resume_activated')`,[task.id]);
  const workspaceEvents=await db.query(`SELECT payload,to_jsonb(e)->>'created_at' AS created_at FROM task_events e WHERE task_id=$1
    AND event_type='managed_workspace_resume_reserved'`,[task.id]);
  if(!allowWorkspaceChain&&workspaceEvents.rowCount)deny();
  const callbacks=await db.query(`SELECT 1 FROM callback_queue WHERE processed_at IS NULL
    AND (task_id=$1 OR run_id IN (SELECT run_id FROM task_runs WHERE task_id=$1))`,[task.id]);
  const runIds=new Set(runs.rows.map(r=>r.run_id));
  if (callbacks.rowCount || !runs.rowCount || runIds.size!==runs.rowCount
    || events.rows.some(event=>!runIds.has(event.payload?.run_id))
    || workspaceEvents.rows.some(event=>!runIds.has(event.payload?.manifest?.old_run_id)||!runIds.has(event.payload?.manifest?.new_run_id))) deny();
  const history=runs.rows.map((run,index)=>{
    const receipt=run.result?.managed_coding_exit;
    const identity=launchIdentity(task,run.run_id,run.context?.coding_launch,{allowWorkspaceInspect:run.workspace_resume_inspect===true});
    const exits=events.rows.filter(e=>e.event_type==='managed_coding_exit_reconciled' && e.payload?.run_id===run.run_id);
    const activations=events.rows.filter(e=>e.event_type==='managed_resume_activated' && e.payload?.run_id===run.run_id);
    const workspace=workspaceEvents.rows.filter(e=>e.payload?.manifest?.old_run_id===run.run_id);
    if (!identity || !receipt || !identityFields.every(key=>receipt[key]===identity[key])
      || receipt.schema_version!=='fleet-coding-inspect/v1' || receipt.status!=='exited' || receipt.retry_safe!==false
      || typeof receipt.claimed_by!=='string' || !receipt.claimed_by.trim() || !Number.isFinite(Date.parse(receipt.claimed_at))
      || !Number.isFinite(Date.parse(receipt.observed_at)) || Date.parse(receipt.observed_at)>Date.now()
      || !Number.isInteger(receipt.exit_code) || receipt.exit_code===0
      || !(receipt.signal===null || /^SIG[A-Z0-9]{1,12}$/.test(receipt.signal ?? ''))
      || run.status!=='failed' || run.error_message!=='managed_coding_worker_exited'
      || run.result.exit_code!==receipt.exit_code || !isDeepStrictEqual(Object.keys(run.result).filter(k=>!['exit_code','managed_coding_exit','artifacts'].includes(k)),[])
      || !isDeepStrictEqual(run.result.artifacts ?? [],[]) || exits.length!==1 || !isDeepStrictEqual(exits[0].payload,receipt)
      || (run.run_id===currentRun ? index!==runs.rowCount-1 || activations.length!==0 || workspace.length!==0
        : activations.length+workspace.length!==1 || (activations.length===1 && (activations[0].payload.claimer!==receipt.claimed_by
          || typeof activations[0].payload.claim_epoch!=='string'))
          || (workspace.length===1 && workspace[0].payload?.manifest?.new_run_id!==runs.rows[index+1]?.run_id))) deny();
    return {identity,receipt,run,activation:activations[0]?.payload ?? null,workspaceActivation:workspace[0] ?? null};
  });
  for (let i=0; i<history.length; i++) {
    const {receipt,activation,run}=history[i];
    const order=await db.query(`SELECT isfinite($1::timestamptz) AND isfinite($2::timestamptz)
      AND isfinite($3::timestamptz) AND $1::timestamptz <= $2::timestamptz
      AND $2::timestamptz <= $3::timestamptz AND $3::timestamptz <= clock_timestamp()
      AND ($4::timestamptz IS NULL OR $4::timestamptz <= $2::timestamptz) AS valid`,
    [receipt.claimed_at,run.started_at,run.ended_at,i ? history[i-1].run.ended_at : null]);
    if (order.rows[0]?.valid!==true) deny();
    if (!activation) continue;
    const comparison=await db.query('SELECT $1::timestamptz = $2::timestamptz AS same',
      [activation.claim_epoch,receipt.claimed_at]);
    if (comparison.rows[0]?.same!==true) deny();
  }
  return history;
}

// 历史事件来自受保护事件账；旧版未保存完整请求，不能独立重算请求哈希。
export async function verifyResumeActivation(db,task,{identity,receipt,activation}) {
  const text=value=>typeof value==='string' && value.trim().length>0;
  if (!activation || !identity || !receipt || identity.task_id!==task.id
    || !identityFields.every(key=>receipt[key]===identity[key]) || activation.run_id!==identity.run_id
    || activation.claimer!==receipt.claimed_by || !text(activation.actor)
    || activation.actor===receipt.claimed_by || !text(activation.authority_id)
    || !/^[a-f0-9]{64}$/.test(activation.request_sha256 ?? '')
    || !text(activation.claim_epoch) || !text(receipt.claimed_at)) deny();
  const comparison=await db.query('SELECT $1::timestamptz = $2::timestamptz AS same',
    [activation.claim_epoch,receipt.claimed_at]);
  if (comparison.rows[0]?.same!==true) deny();
  let report;
  try { report=JSON.parse(activation.report); } catch { deny(); }
  verifyReport({run_id:identity.run_id,claimer:receipt.claimed_by,claim_epoch:activation.claim_epoch,
    authority_claimer:activation.actor},task,report);
}
