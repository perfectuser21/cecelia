import { expect, it } from 'vitest';
import { propsDigest } from '../../lib/notion-projection-engine.js';
import { pool, v1, v2, snapshot, push } from './task-run-projection-fixture.js';

it.each(['create','patch','same'])('真实 PG：%s 中跨微秒变更，重试终态',async phase=>{
 const digest=phase==='same'?propsDigest({status:'running'}):null;
 await pool.query('INSERT INTO task_runs (id,status,updated_at,notion_id,notion_digest) VALUES ($1,$2,$3,$4,$5)',['run','running',v1,phase==='create'?null:'page',digest]);
 const row=await snapshot();let changed=false,posts=0,shown;
 const notion=async(_t,_p,method,body)=>{if(method==='POST')posts++;shown=body.properties.status;return{id:'page'};};
 await push(row,notion,async()=>{if(!changed){changed=true;await pool.query('UPDATE task_runs SET status=$1,updated_at=$2 WHERE id=$3',['success',v2,'run']);}});
 let current=await snapshot();expect(current.notion_id).toBe('page');expect(current.notion_synced_at).toBeNull();
 await push(current,notion);current=await snapshot();expect(current.notion_synced_at).not.toBeNull();expect(shown).toBe('success');expect(posts).toBe(phase==='create'?1:0);
});
it.each(['old-first','new-first'])('真实 PG：并发次序 %s 不重复建页',async order=>{
 await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)',['run','running',v1]);
 const old=await snapshot();await pool.query('UPDATE task_runs SET status=$1,updated_at=$2 WHERE id=$3',['success',v2,'run']);const newer=await snapshot();
 let posts=0,shown;const notion=async(_t,_p,method,body)=>{if(method==='POST')posts++;shown=body.properties.status;return{id:'page'};};
 const [one,two]=order==='old-first'?[old,newer]:[newer,old];await Promise.all([push(one,notion),push(two,notion)]);
 const current=await snapshot();if(!current.notion_synced_at)await push(current,notion);
 expect(posts).toBe(1);expect(shown).toBe('success');expect((await snapshot()).notion_synced_at).not.toBeNull();
});
it('真实 PG：正文失败保留新页并重试',async()=>{
 await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)',['run','running',v1]);
 let posts=0;const notion=async(_t,_p,method)=>{if(method==='POST')posts++;return{id:'page'};};
 await push(await snapshot(),notion,async()=>{throw Error('synthetic body failure');});
 const current=await snapshot();expect(current.notion_id).toBe('page');expect(current.notion_synced_at).toBeNull();
 await push(current,notion);expect(posts).toBe(1);expect((await snapshot()).notion_synced_at).not.toBeNull();
});
it('真实 PG：同一快照的两个推送竞争时只创建一个页面',async()=>{
 await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)',['run','running',v1]);
 const row=await snapshot();let posts=0,entered,unblock;
 const ready=new Promise(resolve=>{entered=resolve;});const gate=new Promise(resolve=>{unblock=resolve;});
 const notion=async()=>{posts++;entered();await gate;return{id:'page'};};
 const first=push(row,notion);await ready;const second=push(row,notion);
 // 基线会进入第二次 POST 并等待 gate；保护后的第二次尝试会直接让出。
 await Promise.race([second,new Promise(resolve=>setTimeout(resolve,250))]);
 unblock();await Promise.all([first,second]);
 expect(posts).toBe(1);expect((await snapshot()).notion_id).toBe('page');
});
