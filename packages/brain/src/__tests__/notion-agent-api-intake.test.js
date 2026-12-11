import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ notion: vi.fn(), create: vi.fn() }));
vi.mock('../recurring-notion-sync.js', () => ({ notionReq: state.notion, getToken: () => 'fixture' }));
vi.mock('../work-routing-store.js', () => ({ createRoutedTask: state.create }));
import { ingestDelegatedPage, NOTION_TASKS_DB } from '../notion-push-sync.js';
const PAGE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ID = '11111111-2222-3333-4444-555555555555';
const env = { NOTION_AGENT_API_SKILL_ENABLED:'true', AGENT_API_SKILLS_ENABLED:'true', OPENAI_AGENTS_API_KEY:'fixture-key', AGENT_SKILL_BUNDLE_ROOT:'/fixture/bundles', NOTION_TENANT_MAP: JSON.stringify({[NOTION_TASKS_DB]:'tenant-1'}) };
const page = (desc='[agent-api-skill:known]') => ({ object:'page', id:PAGE, parent:{type:'database_id',database_id:NOTION_TASKS_DB}, properties: {
  Name:{title:[{plain_text:'任务标题'}]}, Description:{rich_text:[{plain_text:desc}]}, Status:{status:{name:'Delegated'}}
} });
const paragraph = text => ({type:'paragraph', paragraph:{rich_text:[{plain_text:text}]}});
let stored, registry, client, pool;
beforeEach(() => {
 stored=null; registry=[{name:'known',metadata:{agent_api:{source_commit:'a'.repeat(40),bundle_sha256:'b'.repeat(64)}}}];
 client={release:vi.fn(),query:vi.fn(async(sql,args)=>{
  if (sql.includes('FROM pg_constraint')) return {rows:[{}]};
  if (sql.includes('FROM work_routing_receipts r JOIN tasks')) return {rows:stored ? [stored] : []};
  if (sql.includes('FROM skill_registry')) return {rows:registry};
  if (sql.startsWith('UPDATE tasks SET tenant_id')) { stored.tenant_id=args[1]; return {rows:[{id:ID}]}; }
  return {rows:[]};
 })}; pool={connect:vi.fn(async()=>client),query:client.query};
 state.create.mockReset().mockImplementation(async (_db,req)=>{stored={id:ID,task_type:'qiumi_task',title:req.title,description:req.description,payload:req.metadata}; return {task:stored};});
 state.notion.mockReset().mockImplementation(async(_token,_path,method)=>method==='GET'?{results:[paragraph('短正文')],has_more:false}:{});
});
const run=(p=page(), e=env, readBundle=async()=>({}))=>ingestDelegatedPage(pool,'fixture',p,{env:e,readAgentSkillBundle:readBundle});
describe('Agent API Skill 入站',()=>{
 it('冻结短正文、版本、租户并设置专用执行合同和人工闸门',async()=>{
  expect(await run()).toEqual({taskId:ID,kind:'qiumi_task',dispatch:'agents-api-skill'});
  expect(state.create.mock.calls[0][1]).toMatchObject({description:'短正文',requested_task_type:'qiumi_task',metadata:{execution_mode:'agents-api-skill',notion_page_id:PAGE,tenant_id:'tenant-1',headed_manual:true,agent_api_skill:{name:'known',source_commit:'a'.repeat(40),bundle_sha256:'b'.repeat(64)}}});
  expect(state.create.mock.calls[0][3]).toEqual({transaction:'existing'});
  expect(state.notion.mock.calls.at(-1)[3].properties.Description.rich_text[0].text.content).toContain(`brain:${ID}`);
 });
 it.each(['[agent-api-skill:known] [agent-api-skill:known]','[agent-api-skill:../../secret]','[agent-api-skill:known] [workflow:x]','[agent-api-skill:known] [zh:11111111222233334444555555555555]'])('拒绝冲突或无效标记 %s',async desc=>{
  expect((await run(page(desc))).kind).toBe('blocked'); expect(state.create).not.toHaveBeenCalled();
 });
 it('缺运行时配置或版本摘要阻塞',async()=>{
  expect((await run(page(),{})).kind).toBe('blocked');
  registry[0].metadata.agent_api.bundle_sha256='short';
  expect((await run()).kind).toBe('blocked'); expect(state.create).not.toHaveBeenCalled();
 });
 it.each(['AGENT_API_SKILLS_ENABLED', 'OPENAI_AGENTS_API_KEY', 'AGENT_SKILL_BUNDLE_ROOT'])('后台配置缺少 %s 时明确阻塞且不泄露配置',async key=>{
  const invalid={...env,[key]:' '};
  expect((await run(page(),invalid)).kind).toBe('blocked');
  expect(state.create).not.toHaveBeenCalled();
  const receipt=JSON.stringify(state.notion.mock.calls);
  expect(receipt).not.toContain('fixture-key'); expect(receipt).not.toContain('/fixture/bundles');
 });
 it('技能包不可用时阻塞并隐藏错误详情',async()=>{
  expect((await run(page(),env,async()=>{throw Error('/private/bundle fixture-key')})).kind).toBe('blocked');
  expect(state.create).not.toHaveBeenCalled();
  expect(JSON.stringify(state.notion.mock.calls)).not.toMatch(/private\/bundle|fixture-key/);
 });
 it('拒绝无法被技能包读取器接受的相对路径',async()=>{
  expect((await run(page(),{...env,AGENT_SKILL_BUNDLE_ROOT:'relative/path'})).kind).toBe('blocked');
  expect(state.create).not.toHaveBeenCalled();
 });
 it('冻结计划开始和截止，日期按上海时间归一',async()=>{
  const p=page(); p.properties['Plan Date']={date:{start:'2099-02-03',end:'2099-02-04'}};
  expect((await run(p)).taskId).toBe(ID);
  expect(state.create.mock.calls[0][1].metadata).toMatchObject({next_run_at:'2099-02-03T00:00:00+08:00',scheduled_start:'2099-02-03T00:00:00+08:00',scheduled_end:'2099-02-04T23:59:59+08:00'});
 });
 it('截止已过时明确阻塞且不建单',async()=>{
  const p=page(); p.properties['Plan Date']={date:{start:'2020-01-01',end:'2020-01-02'}};
  expect((await run(p)).kind).toBe('blocked'); expect(state.create).not.toHaveBeenCalled();
  expect(JSON.stringify(state.notion.mock.calls)).toContain('截止');
 });
 it('仅接英文任务页，不把数据源当作任务页',async()=>{
  const p=page();p.parent={type:'data_source_id',data_source_id:NOTION_TASKS_DB};
  expect((await run(p)).kind).toBe('blocked');expect(state.create).not.toHaveBeenCalled();
 });
 it('拒绝不完整、空或无法表达的正文',async()=>{
  for(const response of [{results:[],has_more:true,next_cursor:null},{results:[],has_more:false},{results:[{type:'image',image:{}}],has_more:false}]){
   state.notion.mockImplementation(async(_t,_p,method)=>method==='GET'?response:{});
   if(response.results.length===0&&!response.has_more) expect((await run()).kind).toBe('blocked');
   else await expect(run()).rejects.toThrow('agent_task_body_incomplete');
  }
  expect(state.create).not.toHaveBeenCalled();
 });
 it('回执写失败后重试接回原始身份，即使登记已变化也不重复创建',async()=>{
  state.notion.mockImplementationOnce(async()=>({results:[paragraph('短正文')],has_more:false})).mockRejectedValueOnce(Error('write failed'));
  await expect(run()).rejects.toThrow('write failed'); registry=[];
  state.notion.mockResolvedValue({});
  expect((await run()).taskId).toBe(ID);expect(state.create).toHaveBeenCalledTimes(1);
 });
 it('错误或伪造回执不能接管',async()=>{
  expect((await run(page('[agent-api-skill:known] brain:wrong'))).kind).toBe('blocked');
  expect(state.create).not.toHaveBeenCalled();
 });
 it('已存在回执必须匹配任务身份，正确回执不重复追加',async()=>{
  await run(); state.notion.mockClear();
  expect((await run(page(`[agent-api-skill:known] brain:${ID}`))).taskId).toBe(ID);
  expect(state.notion).not.toHaveBeenCalled();
  expect((await run(page('[agent-api-skill:known] brain:wrong'))).kind).toBe('blocked');
 });
});
