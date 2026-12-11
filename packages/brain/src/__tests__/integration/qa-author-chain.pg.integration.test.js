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
it('isolated signed author receipt watchdog chain',async()=>{
 const {directory}=await import('../../execution-directory/directory.js');
 const {dispatchCodingQa}=await import('../../execution-directory/coding-worker.js');
 const {probeTaskLiveness,suspectProcesses}=await import('../../executor.js');
 const {node,server,realFetch,token,setMode}=await fakeFleet(boundary); const pool=getPool();
 try {await directory.withSnapshot({version:'fixture',nodes:[node],expiresAt:Date.now()+30000},async()=>{
  for(const variant of ['bad','wrong','valid']){setMode('running');const f=await fixture(),dispatch=opts=>dispatchCodingQa({...opts,token});const input={pool,task:f.task,candidate:f.candidate,dispatch};
   await advanceRegisteredQaAuthor(input);await pool.query("UPDATE tasks SET started_at=now()-interval '10 minutes', claimed_at=now()-interval '10 minutes' WHERE parent_task_id=$1",[f.id]);const child=(await pool.query('SELECT *,xmin::text AS task_version FROM tasks WHERE parent_task_id=$1',[f.id])).rows[0];
   boundary.connect.mockImplementation(()=>pool.connect());boundary.query.mockImplementation((sql,params)=>/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)?Promise.resolve({rows:[child]}):pool.query(sql,params));
   suspectProcesses.set(child.id,{firstSeen:new Date(Date.now()-300000).toISOString(),tickCount:1});await probeTaskLiveness();suspectProcesses.clear();
   let row=(await pool.query('SELECT status,claimed_by,result FROM tasks WHERE id=$1',[child.id])).rows[0];expect(row).toMatchObject({status:'in_progress',claimed_by:author.OWNER});setMode(variant);
   if(variant==='valid')await advanceRegisteredQaAuthor(input);else await expect(advanceRegisteredQaAuthor(input)).rejects.toThrow('coding_worker_receipt_unconfirmed');
   row=(await pool.query('SELECT status,claimed_by,result FROM tasks WHERE id=$1',[child.id])).rows[0];
   if(variant==='valid')expect(row).toMatchObject({status:'completed',claimed_by:author.OWNER,result:{actor:author.OWNER,evidence:{worker_receipt:{status:'exited',exit_code:0,run_id:author.authorRunId(f.task,author.authorBinding(f.task),0),head:f.candidate.head}}}});else expect(row).toMatchObject({status:'in_progress',claimed_by:author.OWNER});
  }
 });}finally{globalThis.fetch=realFetch;server.closeAllConnections();await new Promise(r=>server.close(r));}
});
