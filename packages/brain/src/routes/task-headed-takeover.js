import { recordDirectorPending } from '../lib/director-events.js';
import {timingSafeEqual} from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';
import {takeOverHeadedTask,headedOwner,headedPostcommitPool} from '../lib/headed-task-owner.js';
import {assertNativeAgentResultWritable,assertNoNativeAgentOwner} from '../lib/native-agent-task-control.js';
const METADATA_FIELDS=new Set(['title','priority','due_at','notion_id','notion_synced_at']);
function authenticate(req){
 const expected=process.env.CECELIA_INTERNAL_TOKEN;
 if(!expected)throw Object.assign(Error('INTERNAL_AUTH_NOT_CONFIGURED'),{statusCode:503});
 const authorization=String(req.headers.authorization??'');
 const supplied=authorization.startsWith('Bearer ')?authorization.slice(7).trim():String(req.headers['x-internal-token']??'');
 const a=Buffer.from(expected),b=Buffer.from(supplied);
 if(a.length!==b.length||!timingSafeEqual(a,b))throw Object.assign(Error('UNAUTHORIZED'),{statusCode:401});
}
function reject(res,error){return res.status(error.statusCode??(['55P03','40P01'].includes(error.code)?409:500)).json({error:error.message});}
export function registerHeadedTakeoverRoute(router,{pool,path='/tasks/:id/headed-takeover'}){
 router.post(path,rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS),async(req,res)=>{
  try{
   authenticate(req);
   const sessionId=String(req.headers['x-session-id']??'');
   if(req.body.sessionId!==sessionId)throw Object.assign(Error('headed_session_mismatch'),{statusCode:400});
   const result=await takeOverHeadedTask(pool,{...req.body,taskId:req.params.id,sessionId});
   res.json(result);
  }catch(error){reject(res,error);}
 });
}
/** 为原PATCH借用同一事务连接；完成COMMIT后才发送JSON，沿用既有审核/完成门禁。 */
export function headedTaskMutation(pool,operation){
 return async(req,res)=>{
  let db,owner,send,status,body,ownerFailure,checked=false;
  const fields=Object.keys(req.body??{});
  const metadataOnly=fields.length>0&&fields.every(field=>METADATA_FIELDS.has(field));
  const afterCommit=[];
  const completion=req.body?.status==='completed';
  let rejection;
  const requestPool={
   async query(sql,params){
    const initialRead=typeof sql==='string'&&/^\s*SELECT\b/i.test(sql)&&/FROM\s+tasks\b/i.test(sql)&&/WHERE\s+id\s*=/i.test(sql);
    const initialWrite=typeof sql==='string'&&/^\s*UPDATE\s+tasks\b/i.test(sql);
    if(!checked&&(initialRead||initialWrite)){
     checked=true;
     const id=req.params.id??req.params.task_id;
     const enriched=initialRead?sql.replace(/SELECT/i,"SELECT payload->'headed_takeover' AS headed_takeover,"):"SELECT payload->'headed_takeover' AS headed_takeover FROM tasks WHERE id=$1";
     send=res.json.bind(res);res.json=value=>{status=res.statusCode;body=value;return res;};
     try{
     db=await pool.connect();await db.query('BEGIN');
     const candidateWrite=Object.hasOwn(req.body?.result??{},'ship_candidate');
     if(candidateWrite)req.managedCandidateDeadline=Date.now()+90000;
     await db.query(`SELECT pg_advisory_xact_lock${candidateWrite?'':'_shared'}(hashtextextended('headed_task_owner:'||$1::text,0))`,[id]);
     if(metadataOnly)return db.query(initialRead?enriched:sql,params);
     await db.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[id]);
     if(req.method==='DELETE'||req.body?.status!==undefined||req.body?.description!==undefined)await assertNoNativeAgentOwner(db,id);
     const fresh=(await db.query("SELECT payload->'headed_takeover' AS headed_takeover FROM tasks WHERE id=$1",[id])).rows[0];
     if(fresh?.headed_takeover){
     authenticate(req);
     owner=await headedOwner(db,id);
     if(!owner||String(req.headers['x-session-id']??'')!==owner.session_id)throw Object.assign(Error('headed_session_mismatch'),{statusCode:409});
     await db.query("SELECT set_config('cecelia.headed_owner_generation',$1,true)",[owner.generation]);
     }
     if(completion)await db.query('SAVEPOINT completion_check');
     }catch(error){ownerFailure=error;throw error;}
     return db.query(initialRead?enriched:sql,params);
    }
    return (db??pool).query(sql,params);
   },
   blockOnRejection(code,block){
    if(!db||!completion||rejection)throw Error('invalid_completion_block');
    rejection={code,block};
   },
   connect:async()=>{if(db)throw Error('headed_nested_transaction_forbidden');return pool.connect();},
   afterCommit:async callback=>{if(!db)return callback(pool);afterCommit.push(callback);return null;},
  };
  try{
   assertNativeAgentResultWritable(req.body?.result);
   await operation(req,res,requestPool);
   if(ownerFailure)throw ownerFailure;
   if(db){
    if (completion && status === 422 && /^DIRECTOR_[A-Z_]+$/.test(body?.code)) {
     requestPool.blockOnRejection(body.code, client => recordDirectorPending(client, req.params.task_id ?? req.params.id, body.code));
    }
    if(rejection && status===422 && body?.code===rejection.code){
     // 保留入口行锁及执行权检查，只提交阻塞记录，丢弃原请求的写入和接棒。
     await db.query('ROLLBACK TO SAVEPOINT completion_check');
     const result=await rejection.block(db);
     if(!result.success)throw Error(result.error||'completion_block_failed');
     await db.query('COMMIT');
     db.release();
     db=null;
     try{await result.afterCommit?.();}
     catch(error){console.error('[task:blocked] 阻塞已提交，事件通知失败',error.message);}
    }else if(status>=400)await db.query('ROLLBACK');else{
     await db.query('COMMIT');
     for(const callback of afterCommit){const hook=await callback(owner?headedPostcommitPool(pool,owner):pool);if(hook?.relay&&body&&typeof body==='object')body.relay=hook.relay;}
    }
    res.json=send;res.status(status??200);send(body??{ok:true});
   }
  }catch(error){if(db)await db.query('ROLLBACK');if(send)res.json=send;reject(res,error);}
  finally{if(db)db.release();}
 };
}
