import {randomUUID} from 'node:crypto';
import {expect, vi} from 'vitest';
import * as transport from '../../recurring-notion-sync.js';
import {runOpsNotionPush} from '../../notion-push-sync.js';
import {ENGLISH_TASKS_DB} from '../../notion-leadgen-dispatch.js';

export async function verifyRunProjection(pool, run, pageId, expected) {
 const dbId=randomUUID(), runPage=randomUUID();
 await pool.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS notion_id text;
 ALTER TABLE task_runs ADD COLUMN IF NOT EXISTS notion_id text, ADD COLUMN IF NOT EXISTS notion_digest text,
 ADD COLUMN IF NOT EXISTS notion_synced_at timestamptz;
 CREATE TABLE working_memory(key text PRIMARY KEY,value_json jsonb);
 CREATE TABLE projection_targets(target text,enabled boolean,config jsonb);
 CREATE TABLE projection_links(target text,entity_type text,entity_id uuid,external_id text);
 CREATE TABLE notion_projection_map(brain_table text,title text,face text,direction text,status text,notion_db_id text)`);
 await pool.query(`INSERT INTO notion_projection_map VALUES ('tasks','Tasks','inlet','both','active',$1),
 ('task_runs','Runs','output','push','active',$2)`,[ENGLISH_TASKS_DB,dbId]);
 const pages=[],blocks=[],updates=[];
 const token=vi.spyOn(transport,'getToken').mockReturnValue('isolated');
 let interrupt=true;
 const mock=vi.spyOn(transport,'notionReq').mockImplementation(async(_token,url,method,body)=>{
  if(url==='/databases/'+dbId && method==='GET')return {properties:{}};
  if(url==='/databases/'+dbId && method==='PATCH')return {properties:body.properties};
  if(url==='/pages' && method==='POST'){pages.push(body);return {id:runPage};}
  if(url==='/pages/'+runPage && method==='PATCH'){updates.push(body);return {id:runPage};}
  const route=url.split('?')[0];
  if(method==='GET' && blocks.some(b=>route==='/blocks/'+b.id+'/children')){
   return {results:blocks.find(b=>route==='/blocks/'+b.id+'/children').toggle.children,has_more:false};
  }
  if(route==='/blocks/'+runPage+'/children'){
   if(method==='GET')return {results:blocks,has_more:false};
   if(method==='PATCH'){
    if(interrupt){interrupt=false;throw Error('fixture_interrupted_body');}
    blocks.push(...structuredClone(body.children).map(b=>({...b,id:randomUUID()})));return {results:body.children};}
  }
  throw Error('unexpected_notion_request');
 });
 try {
  // scheduler-jobs 的 ops-notion-push 每分钟调用此入口。建页后正文写入中断，下一轮必须复用同一页。
  await runOpsNotionPush(pool);
  const read=async()=> (await pool.query('SELECT notion_id,notion_synced_at,status FROM task_runs WHERE id=$1',[run.id])).rows[0];
  expect(await read()).toEqual({notion_id:runPage,notion_synced_at:null,status:run.status});
  expect(blocks).toHaveLength(0);
  await runOpsNotionPush(pool);
  expect(await read()).toMatchObject({notion_id:runPage,status:run.status,notion_synced_at:expect.any(Date)});
  await runOpsNotionPush(pool);
  expect(updates).toHaveLength(1);
  expect(updates[0].properties).toEqual(pages[0].properties);
  expect(blocks).toHaveLength(1);
  expect(pages).toHaveLength(1);
  expect(pages[0].parent.database_id).toBe(dbId);
  expect(pages[0].properties.Task.relation).toEqual([{id:pageId}]);
  expect(pages[0].properties.TaskId.rich_text[0].text.content).toBe(run.task_id);
  expect(pages[0].properties.RunId.rich_text[0].text.content).toBe(run.run_id);
  expect(pages[0].properties.Status.select.name).toBe(run.status);
  expect(JSON.stringify(blocks)).toContain(expected);
  expect(JSON.stringify(blocks)).not.toContain('fixture-only');
  expect(await read()).toMatchObject({notion_id:runPage,status:run.status,notion_synced_at:expect.any(Date)});
 } finally { mock.mockRestore(); token.mockRestore(); }
}
