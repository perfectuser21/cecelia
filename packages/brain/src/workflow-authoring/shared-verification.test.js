import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {createWorkflowAuthoringRouter} from '../routes/workflow-authoring.js';
import {digest} from '../orchestrator/commander-decision.js';

const path='/shared-activities/verification',revision='a'.repeat(40),head='b'.repeat(40);
const auth={'X-Internal-Token':'fixture'};
beforeEach(()=>{vi.stubEnv('NODE_ENV','production');vi.stubEnv('CECELIA_INTERNAL_TOKEN','fixture');});
afterEach(()=>vi.unstubAllEnvs());

function fixture(revision='a'.repeat(40)){
 const state={main:{name:'main',protected:true,commit:{sha:head}},comparison:{status:'ahead',base_commit:{sha:revision},merge_base_commit:{sha:revision}}};
 const tree=[],blobs={};
 for(const [file,text] of Object.entries({
   'workflow-verification/SKILL.md':'---\nname: workflow-verification\nmetadata:\n  version: "1.2.3"\n---\n',
   'workflow-verification/scripts/local.mjs':"export const verificationVersion='1.2.3'; export function definition(){} export async function runActivity(){}",
   'workflow-verification/scripts/originals.mjs':'export const original=true;',
   'activity-authoring/scripts/activity.mjs':'export const activity=true;',
   'activity-authoring/scripts/definition.mjs':'export const draft=true;'
 })){
   const bytes=Buffer.from(text),size=bytes.length;
   const sha=createHash('sha1').update('blob '+size+'\0').update(bytes).digest('hex');
   tree.push({path:file,mode:'100644',type:'blob',sha,size});
   blobs[sha]={encoding:'base64',sha,size,content:bytes.toString('base64')};
 }
 const treeId='c'.repeat(40);
 const fetchFn=vi.fn(async(url,options)=>{
   expect(options.redirect).toBe('error');
   const prefix='https://api.github.com/repos/perfectuser21/zenithjoy-skills/';
   expect(url.startsWith(prefix)).toBe(true);
   const key=url.slice(prefix.length);
   const body={
     'branches/main':state.main,['compare/'+revision+'...'+head+'?per_page=1']:state.comparison,
     ['git/commits/'+revision]:{sha:revision,tree:{sha:treeId}},['git/trees/'+treeId+'?recursive=1']:{sha:treeId,truncated:false,tree}
   }[key]??blobs[key.slice('git/blobs/'.length)];
   return Response.json(body??{},{status:body?200:404});
 });
 const skill_id=randomUUID();
 const query=vi.fn(async(sql,args)=>{
   if(sql.startsWith('SELECT id FROM skill_registry'))return {rows:state.inactive?[]:[{id:skill_id}]};
   if(sql.includes('FROM activities'))return {rows:state.row?[structuredClone(state.row)]:[]};
   if(sql.includes('INSERT INTO activities')){
     const [id,capability_key,activity_key,contract,contract_sha256,contract_source]=args;
     state.row={active_skill_id:skill_id,id,capability_key,activity_key,contract,contract_sha256,contract_source,status:'active',workflow_id:null};
   }else if(sql.includes('INSERT INTO activity_definition_versions')){
     if(state.failVersion)throw Error('私有数据库错误');
     const [id,activity_id,payload,payload_sha256,contract_sha256,source_repo,source_path,source_commit]=args;
     state.row.version={id,activity_id,payload,payload_sha256,contract_sha256,source_repo,source_path,source_commit};
   }else if(sql.includes('UPDATE activities'))state.row.current_definition_version_id=args[1];
   else if(!/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory)/.test(sql))throw Error(sql);
   return {rowCount:1};
 });
 const db={query,connect:vi.fn(async()=>({query,release:vi.fn()}))};
 const app=express().use(express.json()).use(createWorkflowAuthoringRouter({db,sourceOptions:{fetchFn,resolveToken:async()=>'fixture'}}));
 const post=(body={revision})=>request(app).post(path+'/register').set(auth).send(body);
 const get=()=>request(app).get(path).set(auth);
 return {state,skill_id,app,post,get,query,fetchFn,tree};
}

it('共享核验登记与读回必须鉴权，只接收固定提交',async()=>{
 const {app,post,query,fetchFn}=fixture();
 await request(app).get(path).expect(401);
 await request(app).post(path+'/register').send({revision}).expect(401);
 for(const body of [{revision:'main'},{revision,skill_id:randomUUID()},{revision,files:{}},{revision,entry:'other'}])await post(body).expect(400);
 expect(fetchFn).not.toHaveBeenCalled();expect(query).not.toHaveBeenCalled();
});
it('提交参数含路径、查询、片段、编码字符或非字符串时不发起请求',async()=>{
 const {post,fetchFn,query}=fixture();
 for(const value of ['../','%2F','/','?','#','\\','\n','@',':','%00','Ａ']){
   await post({revision:value+revision.slice(value.length)}).expect(400);
 }
 for(const value of [revision.slice(1),revision+'a',revision.toUpperCase(),[revision],null,123]){
   await post({revision:value}).expect(400);
 }
 expect(fetchFn).not.toHaveBeenCalled();expect(query).not.toHaveBeenCalled();
});
it('固定提交保留前导零和全部精度，比较与 Git 读取只访问中央仓',async()=>{
 const fixed='0000123456789abcdef0123456789abcdef01234';
 const {post,fetchFn}=fixture(fixed);
 const {body}=await post({revision:fixed}).expect(200);
 expect(body.binding.revision).toBe(fixed);
 const base='https://api.github.com/repos/perfectuser21/zenithjoy-skills/';
 expect(fetchFn.mock.calls.map(([url])=>url).slice(0,3)).toEqual([
   base+'branches/main',base+'compare/'+fixed+'...'+head+'?per_page=1',base+'git/commits/'+fixed
 ]);
});
it('主线直接命中无须比较，响应身份异常不读取文件',async()=>{
 const same=fixture(head);
 await same.post().expect(200);
 expect(same.fetchFn.mock.calls[1][0]).toMatch(/git\/commits\/b{40}$/);
 for(const bad of [f=>f.state.main.commit.sha='../',f=>f.state.comparison.base_commit.sha='other',f=>f.state.comparison.merge_base_commit.sha=head]){
   const f=fixture();bad(f);await f.post().expect(422);
   expect(f.fetchFn.mock.calls.some(([url])=>url.includes('/git/commits/'))).toBe(false);
 }
});
it('拒绝未合入主线、未保护和错误 Git 对象，不碰数据库',async()=>{
 for(const change of [f=>f.state.main.protected=false,f=>f.state.comparison.status='diverged',f=>f.tree[1].mode='120000']){
   const f=fixture();change(f);await f.post().expect(422);expect(f.query).not.toHaveBeenCalled();
 }
});
it('冻结的活动版本与宿主绑定一致，重放不写入，原有冲突不会被覆盖',async()=>{
 const {post,get,state,query,skill_id}=fixture();
 await get().expect(404);
 const {body}=await post().expect(200);
 expect((await post().expect(200)).body).toEqual(body);
 expect((await get().expect(200)).body).toEqual(body);
 const {registry,binding}=body;
 expect(registry.contract_sha256).toBe(digest(registry.contract));
 expect(registry.version.payload.contract).toEqual(registry.contract);
 expect(binding).toEqual({activity_id:registry.id,version_id:registry.version.id,skill_id,version:'1.2.3',revision,
   entry:'workflow-verification/scripts/local.mjs#runActivity',files:registry.contract.files,contract_sha256:registry.contract_sha256});
 expect(Object.keys(binding.files)).toHaveLength(4);
 state.row.version.payload.contract_sha256='0'.repeat(64);
 await get().expect(409);await post().expect(409);
 expect(query.mock.calls.at(-1)[0]).toBe('ROLLBACK');
 expect(query.mock.calls.filter(([sql])=>/INSERT INTO|UPDATE activities/.test(sql))).toHaveLength(3);
});

it('未登记技能、旧活动冲突与冻结失败均回滚，既有活动不改动',async()=>{
 for(const [state,status] of [[{inactive:true},409],[{row:{id:randomUUID(),status:'active',workflow_id:null}},409],[{failVersion:true},500]]){
   const f=fixture();
   Object.assign(f.state,state);
   const result=await f.post().expect(status);
   expect(result.text).not.toContain('私有数据库错误');
   expect(f.query.mock.calls.at(-1)[0]).toBe('ROLLBACK');
   expect(f.query.mock.calls.some(([sql])=>/UPDATE activities|COMMIT/.test(sql))).toBe(false);
   if(status===409)expect(f.query.mock.calls.some(([sql])=>/INSERT INTO/.test(sql))).toBe(false);
 }
});
