import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {actionIdentity,digest} from '../../src/orchestrator/commander-decision.js';

function requireProof(condition,reason) {
  if(!condition)throw Error('workflow_recovery_'+reason);
}

function requireGone(pid) {
  requireProof(Number.isSafeInteger(pid)&&Math.abs(pid)>1,'process_invalid');
  try {process.kill(pid,0);}
  catch(error){requireProof(error.code==='ESRCH','process_unknown');return;}
  throw Error('workflow_recovery_executor_live');
}

export function privateFile(file,limit) {
  requireProof(fs.realpathSync(file)===file,'file_redirected');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW);
  try{
    const stat=fs.fstatSync(fd);
    requireProof(stat.isFile()&&stat.nlink===1&&stat.size<=limit&&stat.uid===process.getuid()
      &&(stat.mode&0o077)===0,'file_invalid');
    return fs.readFileSync(fd,'utf8');
  }finally{fs.closeSync(fd);}
}

const prefix='@native-server:';
export async function nativeRecovery({pool,store,run,verify,runDir,scope,readbackVerifier}) {
  const deadline_ms=run.cleanup_deadline_ms??run.deadline_ms;
  const context={scope,readbackVerifier,runtime_revision:run.runtime_revision,hostname:os.hostname(),directory:fs.realpathSync(runDir)};
  const identity=n=>actionIdentity(run,prefix+String(n).padStart(10,'0'),context);
  const parent=await store.lookup(actionIdentity(run,'@native-parent',{runtime_revision:run.runtime_revision}));
  const {rows}=await pool.query(`SELECT activity_key FROM commander_activity_actions
    WHERE run_id=$1 AND activity_key LIKE '@native-server:%' ORDER BY activity_key DESC LIMIT 1`,[run.run_id]);
  let index=rows.length?Number(rows[0].activity_key.slice(prefix.length)):0;
  let previous;
  if(rows.length&&parent?.state!=='settled') {
    requireProof(parent?.state==='reserved','parent_missing');
    requireProof(Number.isSafeInteger(index)&&index>0&&identity(index).activity_key===rows[0].activity_key,'checkpoint_invalid');
    const row=await store.lookup(identity(index)).catch(error=>{
      if(error.message==='commander_action_identity_conflict')throw Error('workflow_recovery_scope_changed');
      throw error;
    });
    requireProof(row?.state==='settled'&&row.deadline_ms===deadline_ms,'checkpoint_incomplete');
    previous=row.result;
    requireGone(previous.host);
    requireGone(previous.pid);
    requireGone(-previous.pid);
  }
  async function check() {
    await verify();
    requireProof(Date.now()<run.deadline_ms,'deadline');
    const {rowCount}=await pool.query(`SELECT 1 FROM commander_activity_actions
      WHERE run_id=$1 AND activity_key<>'@native-parent' AND state='reserved' LIMIT 1`,[run.run_id]);
    requireProof(rowCount===0,'action_pending');
  }
  return {
    async register(pid,threadId,prompt) {
      await check();
      if(previous)requireGone(-previous.pid);
      const record={host:process.pid,pid,thread_id:threadId,prompt_sha256:digest(prompt)};
      if(previous)requireProof(previous.thread_id===threadId&&previous.prompt_sha256===record.prompt_sha256,'thread_drift');
      const id=identity(++index);
      requireProof((await store.reserve(id,{deadline_ms})).created,'checkpoint_conflict');
      previous=await store.settle(id,record);
      await verify();
    },
    async recover() {
      await check();
      requireProof(previous,'checkpoint_missing');
      return previous;
    },
  };
}

export function pendingTools() {
  const active=new Set();
  return {
    observe(event) {
      if(event?.type==='child.started')active.add('child:'+event.child_id);
      if(event?.type==='turn.completed')active.delete('child:'+event.thread_id);
      // 旧进度流的 fail 无法证明执行已停止。只接受受管路由确认的终态。
      if(event?.type==='activity.transition'&&event.settled===true&&
        event.input?.execution_stopped===true&&event.input.external_effect==='none')
        active.delete('activity:'+event.input.id);
      if(event?.type==='activity.progress'){
        const key='activity:'+event.id;
        if(event.action==='start')active.add(key);
        if(event.action==='delivered')active.delete(key);
      }
      if(!event?.item)return;
      const key=JSON.stringify([event.thread_id,event.item.id]);
      if(event.type==='item.started')active.add(key);
      if(event.type==='item.completed')active.delete(key);
    },
    check(){requireProof(!active.size,'tool_pending');},
  };
}
