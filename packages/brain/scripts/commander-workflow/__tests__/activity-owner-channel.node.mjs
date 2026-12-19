import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {openActivityOwnerChannel,connectActivityOwnerChannel} from '../activity-owner-channel.mjs';

test('Worker 每次动作前向原持有者核权，所有权丢失立即取消',async t=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'activity-owner-')));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const identity={task_id:'task',run_id:'run',activity_key:'collect',action_id:'a'.repeat(64)};
 let held=true,checks=0;
 const owner=await openActivityOwnerChannel({directory:dir,identity,assertOwner:async()=>{checks++;if(!held)throw Error('lost');}});
 t.after(()=>owner.close());
 const worker=await connectActivityOwnerChannel(owner.descriptor,identity);
 t.after(()=>worker.close());
 await worker.assertOwner();assert.equal(checks,1);
 held=false;
 await assert.rejects(worker.assertOwner(),/activity_owner_lost/);
 assert.equal(worker.signal.aborted,true);
});

test('错误身份或访问令牌不获得执行权；原持有者关闭时取消 Worker',async t=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'activity-owner-')));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const identity={task_id:'task',run_id:'run',activity_key:'collect',action_id:'a'.repeat(64)};
 const owner=await openActivityOwnerChannel({directory:dir,identity,assertOwner:async()=>{}});
 t.after(()=>owner.close());
 await assert.rejects(connectActivityOwnerChannel({...owner.descriptor,token:'0'.repeat(64)},identity),/activity_owner_lost/);
 await assert.rejects(connectActivityOwnerChannel(owner.descriptor,{...identity,run_id:'other'}),/activity_owner_lost/);
 const worker=await connectActivityOwnerChannel(owner.descriptor,identity);
 t.after(()=>worker.close());
 const stopped=new Promise(resolve=>worker.signal.addEventListener('abort',resolve,{once:true}));
 await owner.close();await stopped;
 assert.equal(worker.signal.aborted,true);
});

test('真实子进程失去原持有者连接后立即终止执行权',async t=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'activity-owner-process-')));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const identity={task_id:'task',run_id:'run',activity_key:'collect',action_id:'a'.repeat(64)};
 const owner=await openActivityOwnerChannel({directory:dir,identity,assertOwner:async()=>{}});
 t.after(()=>owner.close());
 const entry=new URL('../activity-owner-channel.mjs',import.meta.url).href;
 const source=`import {connectActivityOwnerChannel} from ${JSON.stringify(entry)};
  const c=await connectActivityOwnerChannel(JSON.parse(process.env.TEST_OWNER),JSON.parse(process.env.TEST_IDENTITY));
  delete process.env.TEST_OWNER;await c.assertOwner();process.stdout.write('ready\\n');
  await new Promise(resolve=>c.signal.addEventListener('abort',resolve,{once:true}));process.stdout.write('stopped\\n');`;
 const child=spawn(process.execPath,['--input-type=module','-e',source],{stdio:['ignore','pipe','pipe'],env:{...process.env,TEST_OWNER:JSON.stringify(owner.descriptor),TEST_IDENTITY:JSON.stringify(identity)}});
 t.after(()=>child.kill('SIGKILL'));
 let text='';child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>text+=chunk);
 const until=Date.now()+3000;
 while(!text.includes('ready\n')&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,10));
 assert.match(text,/ready\n/);
 const closed=once(child,'close');await owner.close();
 const [code]=await closed;assert.equal(code,0);assert.match(text,/stopped\n/);
});
