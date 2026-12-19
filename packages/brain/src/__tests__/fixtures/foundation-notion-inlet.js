import {createHash} from 'node:crypto';
import {expect,vi} from 'vitest';
import * as transport from '../../recurring-notion-sync.js';
import {ingestDelegatedPage} from '../../notion-push-sync.js';
import {ENGLISH_TASKS_DB} from '../../notion-leadgen-dispatch.js';

// 只模拟 Notion 网络。页面选择、版本绑定、入账与重复投递均走调度器实际使用的入口。
export async function ingestApiWorkflow(fixture,pageId,bindingJson,input,zhId,choice) {
 const {key,pool}=fixture;
 const page={id:pageId,parent:{type:'database_id',database_id:ENGLISH_TASKS_DB},properties:{
  Name:{title:[{plain_text:'API Skill 验收'}]},Status:{status:{name:'Delegated'}},
  Description:{rich_text:[{plain_text:'[workflow:'+key+']'}]},
 }};
 const env={NOTION_FOUNDATION_BINDINGS:bindingJson,NOTION_TENANT_MAP:JSON.stringify({[ENGLISH_TASKS_DB]:'fixture'})};
 if(zhId){
  const db='c69c40c2-ba63-8271-badf-01c5410d8929';
  env.NOTION_GTD_DB_ID=db;
  delete env.NOTION_FOUNDATION_BINDINGS;
  env.NOTION_FOUNDATION_SCOPES=JSON.stringify([{source_database_id:db,source_tenant_id:'default',
   tenant_id:JSON.parse(bindingJson)[key].tenant_id,machine_id:'fixture-host',repo:fixture.definition.runtime.profile_ref.repo}]);
  page.properties.Description.rich_text[0].plain_text='[zh:'+zhId.replaceAll('-','')+'] [workflow:'+key+']';
 }
 const receipts=[];
 const req=vi.spyOn(transport,'notionReq').mockImplementation(async(_token,url,method,body)=>{
  if(zhId&&method==='GET'&&url==='/pages/'+zhId)return {
   id:zhId,parent:{type:'database_id',database_id:env.NOTION_GTD_DB_ID},properties:{
    名称:{title:[{plain_text:'生产流程验收'}]},状态:{status:{name:'委派'}},
    执行方式:{select:choice?{name:choice}:null},
    备注:{rich_text:[{plain_text:'[workflow:'+key+']'}]},
    OpenClaw任务号:{rich_text:[{plain_text:'en:'+pageId.replaceAll('-','')}]},
   }};
  if(method==='GET'&&url.split('?')[0]==='/blocks/'+(zhId??pageId)+'/children'){
   return {results:[{type:'paragraph',paragraph:{rich_text:[{plain_text:JSON.stringify(input)}]}}],has_more:false};
  }
  if(method==='PATCH'&&url==='/pages/'+pageId){
   receipts.push(body.properties.Description.rich_text[0].text.content);
   return {id:pageId};
  }
  throw Error('unexpected_notion_inlet_request');
 });
 try {
  const ingest=()=>ingestDelegatedPage(pool,'isolated',page,{env});
  const order=await ingest();
  expect(order.kind).toBe('workflow_dispatch');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toContain('brain:'+order.taskId);
  const {rows}=await pool.query("SELECT id,payload FROM tasks WHERE payload->>'notion_page_id'=$1",[pageId]);
  expect(rows).toHaveLength(1);
  const binding=JSON.parse(bindingJson)[key];
  if(zhId)expect(rows[0].payload).toMatchObject({notion_zh_page_id:zhId,requires_native_agent:true});
  const digest='sha256:'+createHash('sha256').update(fixture.profileDocument).digest('hex');
  const {profile}=JSON.parse(fixture.profileDocument);
  expect(profile.commander.provider).toBe('openai_agents');
  expect(Object.keys(profile.files).some(file=>file.endsWith('/SKILL.md'))).toBe(true);
  expect(rows[0]).toMatchObject({id:order.taskId,payload:{workflow_key:key,workflow_input:input,
   workflow_definition:{release_id:binding.release_id,workflow_id:binding.workflow_id},
   foundation_request:{runtime:{profile_ref:{digest}}}}});
  page.properties.Description.rich_text=[{plain_text:receipts[0]}];
  expect(await ingest()).toEqual({taskId:null,kind:'skipped'});
  expect(receipts).toHaveLength(1);
  return order;
 } finally {req.mockRestore();}
}
