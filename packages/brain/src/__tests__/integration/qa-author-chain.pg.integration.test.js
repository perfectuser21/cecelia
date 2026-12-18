import {expect,it,vi} from 'vitest';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';
import {advanceRegisteredQaAuthor} from '../../lib/registered-qa-author.js';
import {fixture,getPool} from './qa-chain-db-fixture.js';
import {fakeFleet} from './qa-chain-fleet-fixture.js';
const boundary=vi.hoisted(()=>({query:vi.fn(),connect:vi.fn(),node:null,grant:null}));
// 本机进程、目录授权和待扫描任务选择为测试边界；作者状态机、验签和任务读写使用真实实现。
vi.mock('../../db.js',()=>({default:boundary}));
vi.mock('child_process',()=>({spawn:vi.fn(),execSync:vi.fn(()=>'0\n')}));
vi.mock('../../execution-directory/store.js',async original=>({...await original(),authorize:async(db,input,operation)=>operation({node:boundary.node,grant:boundary.grant},db)}));
vi.mock('../../execution-directory/registered-coding-repository.js',async original=>({...await original(),readRegisteredBase:async repo=>({base_repo:repo,base_sha:'a'.repeat(40),base_ref:'refs/heads/main'})}));
it('启动和运行期均保留无本机进程的远端作者及其重审，只有当前签名回执可以收口',async()=>{
 const {directory}=await import('../../execution-directory/directory.js');
 const {dispatchCodingQa}=await import('../../execution-directory/coding-worker.js');
 const {probeTaskLiveness,suspectProcesses,syncOrphanTasksOnStartup}=await import('../../executor.js');
 const {node,server,realFetch,token,setMode}=await fakeFleet(boundary); const pool=getPool();
 try {await directory.withSnapshot({version:'fixture',nodes:[node],expiresAt:Date.now()+30000},async()=>{
  for(const variant of ['retry','bad','wrong','valid']){setMode('running');const f=await fixture(),dispatch=opts=>dispatchCodingQa({...opts,token});const input={pool,task:f.task,candidate:f.candidate,dispatch};
   await advanceRegisteredQaAuthor(input);
   if(variant==='retry') {
    await pool.query(`UPDATE tasks SET result=jsonb_set(coalesce(result,'{}'::jsonb),'{qa_author_retry}','{"attempt":1}'::jsonb)
      WHERE parent_task_id=$1`,[f.id]);
   }
   await pool.query("UPDATE tasks SET started_at=now()-interval '10 minutes', claimed_at=now()-interval '90 minutes' WHERE parent_task_id=$1",[f.id]);const child=(await pool.query('SELECT *,xmin::text AS task_version FROM tasks WHERE parent_task_id=$1',[f.id])).rows[0];
   boundary.connect.mockImplementation(()=>pool.connect());
   // 仅限制扫描范围，使用生产 SELECT 返回的版本、执行者与父子身份。
   boundary.query.mockImplementation((sql,params)=>/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)
     ? pool.query('SELECT * FROM ('+sql+') AS scanned WHERE id=$1',[child.id])
     : pool.query(sql,params));
   expect(child.payload.current_run_id).toBeFalsy();
   expect(child.payload.watchdog_retry_count).toBeUndefined();
   const startup=await syncOrphanTasksOnStartup();
   const preserved=await pool.query('SELECT status,claimed_by,payload,xmin::text AS task_version FROM tasks WHERE id=$1',[child.id]);
   expect(preserved.rows[0]).toEqual({status:'in_progress',claimed_by:author.OWNER,
     payload:child.payload,task_version:child.task_version});
   expect(startup).toMatchObject({external_skipped:1,requeued:0,rebuilt:0});
   suspectProcesses.set(child.id,{firstSeen:new Date(Date.now()-300000).toISOString(),tickCount:1});await probeTaskLiveness();suspectProcesses.clear();
   let row=(await pool.query('SELECT status,claimed_by,result FROM tasks WHERE id=$1',[child.id])).rows[0];expect(row).toMatchObject({status:'in_progress',claimed_by:author.OWNER});
   if(variant==='retry'){expect(row.result.qa_author_retry.attempt).toBe(1);continue;}
   setMode(variant);
   if(variant==='valid')await advanceRegisteredQaAuthor(input);else await expect(advanceRegisteredQaAuthor(input)).rejects.toThrow('coding_worker_receipt_unconfirmed');
   row=(await pool.query('SELECT status,claimed_by,result FROM tasks WHERE id=$1',[child.id])).rows[0];
   if(variant==='valid')expect(row).toMatchObject({status:'completed',claimed_by:author.OWNER,result:{actor:author.OWNER,evidence:{worker_receipt:{status:'exited',exit_code:0,run_id:author.authorRunId(f.task,author.authorBinding(f.task),0),head:f.candidate.head}}}});else expect(row).toMatchObject({status:'in_progress',claimed_by:author.OWNER});
  }
 });}finally{globalThis.fetch=realFetch;server.closeAllConnections();await new Promise(r=>server.close(r));}
});
