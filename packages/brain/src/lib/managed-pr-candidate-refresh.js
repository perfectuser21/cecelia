import { isDeepStrictEqual } from 'node:util';
import { managedCandidateDigest } from './managed-pr-candidate-write.js';

export async function readChain(db,sql,values) {
 if(typeof db.connect!=='function'||typeof db.release==='function')return db.query(sql,values);
 const client=await db.connect();
 try {
  await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='85s'");
  const result=await client.query(sql,values);await client.query('COMMIT');return result;
 } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error;}
 finally {client.release();}
}

// The reservation reader has already validated every action's original request and signed update receipt.
export async function verifyCandidateRefresh(db,task,previous,manifest,remote,options={}) {
 const fail=()=>{throw Error('managed_pr_candidate_unconfirmed');};
 const outgoing=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed' AND payload->>'old_run_id'=$2",[task.id,previous?.current_run_id]);
 if(outgoing.rowCount>1||(outgoing.rowCount===1&&(!options.allowExistingRefresh||outgoing.rows[0].payload?.run_id!==manifest.new_run_id)))fail();
 const updates=manifest.pr_updates;
 if(!Array.isArray(updates)||!updates.length||previous?.head_sha===remote.head)fail();
 const start=updates.findIndex(update=>update.old_head===previous.head_sha);
 if(start<0)fail();const chain=updates.slice(start);
 if(chain.at(-1).new_head!==remote.head||chain.at(-1).main!==remote.main
  ||chain.some((u,i)=>u.task_id!==task.id||u.claimed_by!==manifest.claimed_by||u.repo!==manifest.repo
   ||u.branch!==manifest.branch||u.pr_number!==remote.number||(i>0&&chain[i-1].new_head!==u.old_head)))fail();
 const used=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'run_id'=$2",[task.id,previous.current_run_id]);
 if(used.rowCount>1)fail();let main;
 if(used.rowCount) {
  const review=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized' AND payload->>'permit_id'=$2",[task.id,used.rows[0].payload?.permit_id]);
  if(review.rowCount!==1)fail();main=review.rows[0].payload?.main_sha;
 } else {
  const prior=await db.query("SELECT payload#>>'{manifest,pr,main}' AS main FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[task.id,previous.current_run_id]);
  if(prior.rowCount!==1)fail();main=prior.rows[0].main;
 }
 if(!/^[a-f0-9]{40}$/.test(main??''))fail();
 const historical={...remote,head:previous.head_sha,main};
 const {verifyPriorManagedReview}=await import('./managed-pr-review.js');
 const prior=await verifyPriorManagedReview(db,task,previous,manifest,historical,{...options,requireNoOutgoing:true});
 return {schema_version:'managed-candidate-refresh/v1',old_run_id:previous.current_run_id,
  old_candidate_sha256:managedCandidateDigest(previous),old_head_sha:previous.head_sha,head_sha:remote.head,main_sha:remote.main,
  update_action_ids:chain.map(u=>u.action_id),prior};
}

export function refreshedCandidate(previous,runId,headSha,recordedAt,evidence) {
 const {dod_report_link:_link,dod_report_links:_links,...rest}=previous;
 return {...rest,current_run_id:runId,head_sha:headSha,recorded_at:recordedAt,facts:[],evidence,dod_evidence:{}};
}
export function sameRefreshedCandidate(previous,candidate,runId,headSha) {
 const item=candidate?.evidence?.[0];
 if(!Array.isArray(candidate?.evidence)||candidate.evidence.length!==1||!item||Object.keys(item).sort().join(',')!=='command,path,result,sha256'
  ||item.command!=='gh pr view --json number,url,state,headRefOid'||item.result!=='OBSERVED'
  ||typeof item.path!=='string'||!item.path.startsWith('/')||item.path.includes('/../')||/[\r\n\0]/.test(item.path)||!/^[a-f0-9]{64}$/.test(item.sha256??''))return false;
 return typeof candidate?.recorded_at==='string'&&Number.isFinite(Date.parse(candidate.recorded_at))
  &&isDeepStrictEqual(candidate,refreshedCandidate(previous,runId,headSha,candidate.recorded_at,candidate.evidence));
}

export async function verifyRefreshOrigin(db,task,candidate,manifest,remote,recorded,options={}) {
 const fail=()=>{throw Error('managed_pr_candidate_unconfirmed');};
 const events=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed' AND payload->>'run_id'=$2",[task.id,candidate.current_run_id]);
 if(!Object.hasOwn(recorded,'refreshed_from')) {if(events.rowCount)fail();return;}
 if(events.rowCount!==1)fail();const link=events.rows[0].payload;
 if(!link||link.old_run_id!==recorded.refreshed_from||link.task_id!==task.id||link.run_id!==candidate.current_run_id
  ||link.claim_epoch!==manifest.claim_epoch||link.head_sha!==remote.head||link.main_sha!==remote.main)fail();
 const currentDigest=managedCandidateDigest(candidate);
 let cursor=currentDigest;const seen=new Set();
 if(cursor!==link.new_candidate_sha256) {
  const steps=await readChain(db,`WITH RECURSIVE chain AS (
    SELECT payload,ARRAY[payload->>'new_candidate_sha256',payload->>'old_candidate_sha256'] AS visited,1 AS depth
      FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_advanced'
       AND payload->>'run_id'=$2 AND payload->>'new_candidate_sha256'=$3
    UNION ALL
    SELECT e.payload,array_append(c.visited,e.payload->>'old_candidate_sha256'),c.depth+1
      FROM chain c JOIN task_events e ON e.task_id=$1 AND e.event_type='managed_pr_candidate_advanced'
       AND e.payload->>'run_id'=$2 AND e.payload->>'new_candidate_sha256'=c.payload->>'old_candidate_sha256'
      WHERE c.payload->>'old_candidate_sha256'<>$4 AND NOT (e.payload->>'old_candidate_sha256'=ANY(c.visited))
   ) SELECT c.payload,c.depth,(SELECT count(*)::int FROM task_events e WHERE e.task_id=$1
      AND e.event_type='managed_pr_candidate_advanced' AND e.payload->>'run_id'=$2
      AND e.payload->>'old_candidate_sha256'=c.payload->>'old_candidate_sha256') AS outgoing
    FROM chain c ORDER BY c.depth`,[task.id,candidate.current_run_id,cursor,link.new_candidate_sha256]);
  for(const row of steps.rows) {
   const step=row.payload;
   if(seen.has(cursor)||row.depth!==seen.size+1||row.outgoing!==1||Object.keys(step).sort().join(',')!=='claim_epoch,new_candidate_sha256,old_candidate_sha256,run_id,schema_version,task_id'
    ||step.schema_version!=='managed-pr-candidate-advanced/v1'||step.task_id!==task.id||step.run_id!==candidate.current_run_id
    ||step.claim_epoch!==manifest.claim_epoch||step.new_candidate_sha256!==cursor||!/^[a-f0-9]{64}$/.test(step.old_candidate_sha256??''))fail();
   seen.add(cursor);cursor=step.old_candidate_sha256;
  }
  if(cursor!==link.new_candidate_sha256)fail();
 }
 if(currentDigest===link.new_candidate_sha256&&!sameRefreshedCandidate(link.old_candidate,candidate,candidate.current_run_id,remote.head))fail();
 const proof=await verifyCandidateRefresh(db,task,link.old_candidate,manifest,remote,{...options,allowExistingRefresh:true});
 if(!Object.entries(proof).every(([key,value])=>isDeepStrictEqual(link[key],value)))fail();
 return;
}
