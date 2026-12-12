import {createHash} from 'node:crypto';
import {expect,vi} from 'vitest';
import * as transport from '../../recurring-notion-sync.js';
import {ingestDelegatedPage} from '../../notion-push-sync.js';
import {ENGLISH_TASKS_DB} from '../../notion-leadgen-dispatch.js';

// 只模拟 Notion 网络。页面选择、版本绑定、入账与重复投递均走调度器实际使用的入口。
export async function ingestApiWorkflow(fixture,pageId,bindingJson,input) {
 const {key,pool}=fixture;
 const page={id:pageId,parent:{type:'database_id',database_id:ENGLISH_TASKS_DB},properties:{
  Name:{title:[{plain_text:'API Skill 验收'}]},Status:{status:{name:'Delegated'}},
  Description:{rich_text:[{plain_text:'[workflow:'+key+']'}]},
 }};
 const env={NOTION_FOUNDATION_BINDINGS:bindingJson,NOTION_TENANT_MAP:JSON.stringify({[ENGLISH_TASKS_DB]:'fixture'})};
 const receipts=[];
 const req=vi.spyOn(transport,'notionReq').mockImplementation(async(_token,url,method,body)=>{
  if(method==='GET'&&url.split('?')[0]==='/blocks/'+pageId+'/children'){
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
