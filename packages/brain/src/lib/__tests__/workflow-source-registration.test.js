import { it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { registerWorkflowSource } from '../workflow-source-registration.js';
import { readCentralWorkflow } from '../central-workflow-bundle.js';
vi.mock('../central-workflow-bundle.js',async importOriginal=>({
 ...await importOriginal(), readCentralWorkflow:vi.fn(),
}));
const id='11111111-1111-4111-8111-111111111111', capability='22222222-2222-4222-8222-222222222222';
const input=()=>({workflow_id:id,capability_id:capability,revision:'a'.repeat(40),actor:'Codex',
 source_repo:'perfectuser21/zenithjoy-workspace',source_capability:'douyin_video_publish',source_path:'product-map/contracts/douyin_video_publish.yaml',source_workflow:'douyin-video-publish',
 expected:{source_repo:null,source_path:null,source_workflow:null,source_capability:null,contract_sync_revision:0}});
const doc=()=>({capability:'android_worker_publish',contract_key:'douyin_video_publish',workflow:'douyin-video-publish',brain_workflow_key:'douyin_video_publish.android',source_repo:'perfectuser21/zenithjoy-workspace',activities:[]});
function fixture(change={}) {
 const row={id,key:'douyin_video_publish.android',capability_id:capability,capability_code:'android_worker_publish',status:'active',...input().expected,...change};
 const client={query:vi.fn(async(sql,args)=>{
  if(sql.startsWith('SELECT'))return {rows:[{...row}]};
  if(sql.startsWith('UPDATE')){Object.assign(row,{source_repo:args[1],source_path:args[2],source_workflow:args[3],source_capability:args[4],contract_sync_revision:1});return {rows:[{...row}]};}
  return {rows:[]};}),release:vi.fn()};
 return {pool:{connect:vi.fn(async()=>client)},client,row};
}
it('固定Git合同身份与CAS旧来源核准后只绑定现有流程，回读返回原身份',async()=>{
 const f=fixture();const receipt=await registerWorkflowSource(f.pool,input(),{readContract:async()=>({document:doc(),sha256:'f'.repeat(64)})});
 expect(receipt).toMatchObject({workflow_id:id,capability_id:capability,source_commit:'a'.repeat(40),readback_verified:true,contract_sync_revision:1});
 expect(f.client.query.mock.calls.filter(([s])=>s.startsWith('UPDATE'))).toHaveLength(1);
 expect(f.client.query.mock.calls.some(([s])=>/INSERT|activities|steps/.test(s))).toBe(false);
});
it.each([{contract_sync_revision:1},{source_repo:'wrong/repo'},{capability_id:'33333333-3333-4333-8333-333333333333'},{capability_code:'wrong'},{capability_code:null},{status:'retired'}])('旧来源/revision/真实能力变化拒绝且回滚',async change=>{
 const f=fixture(change);await expect(registerWorkflowSource(f.pool,input(),{readContract:async()=>({document:doc(),sha256:'f'.repeat(64)})})).rejects.toMatchObject({status:409});
 expect(f.client.query.mock.calls.some(([s])=>s.startsWith('UPDATE'))).toBe(false);expect(f.client.query).toHaveBeenCalledWith('ROLLBACK');
});
it.each(['capability','contract_key','workflow','brain_workflow_key','source_repo'])('固定合同%s错误不绑定',async field=>{
 const f=fixture(),d=doc();d[field]='wrong';await expect(registerWorkflowSource(f.pool,input(),{readContract:async()=>({document:d,sha256:'f'.repeat(64)})})).rejects.toBeTruthy();
 expect(f.client.query.mock.calls.some(([s])=>s.startsWith('UPDATE'))).toBe(false);
});
it('缺CAS字段或可变revision在网络和事务前拒绝',async()=>{
 const f=fixture(),readContract=vi.fn();const p=input();delete p.expected.source_path;
 await expect(registerWorkflowSource(f.pool,p,{readContract})).rejects.toMatchObject({status:400});
 await expect(registerWorkflowSource(f.pool,{...input(),revision:'main'},{readContract})).rejects.toMatchObject({status:400});
 expect(readContract).not.toHaveBeenCalled();expect(f.pool.connect).not.toHaveBeenCalled();
});
it('真实Git固定commit/tree/blob字节核验，污染blob在事务前拒绝',async()=>{
 const f=fixture(),bytes=Buffer.from(JSON.stringify(doc())),blobSha=createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`),bytes])).digest('hex');
 const fetchFn=vi.fn(async url=>({ok:true,json:async()=>url.includes('/git/commits/')?{sha:'a'.repeat(40),tree:{sha:'b'.repeat(40)}}:url.includes('/git/trees/')?{sha:'b'.repeat(40),truncated:false,tree:[{path:input().source_path,type:'blob',mode:'100644',sha:blobSha}]}:{sha:blobSha,encoding:'base64',size:bytes.length,content:bytes.toString('base64')}}));
 expect((await registerWorkflowSource(f.pool,input(),{fetchFn,resolveToken:async()=> 'test-only'})).readback_verified).toBe(true);
 expect(fetchFn.mock.calls.every(([u])=>u.startsWith('https://api.github.com/repos/perfectuser21/zenithjoy-workspace/git/'))).toBe(true);
 const bad=fixture();await expect(registerWorkflowSource(bad.pool,input(),{fetchFn:async u=>{const r=await fetchFn(u);return {ok:true,json:async()=>({...await r.json(),...(u.includes('/git/blobs/')?{content:Buffer.alloc(bytes.length).toString('base64')}:{})})};},resolveToken:async()=> 'test-only'})).rejects.toMatchObject({code:'WORKFLOW_SOURCE_BLOB_MISMATCH'});
 expect(bad.pool.connect).not.toHaveBeenCalled();
});
it('Git树内blob引用必须是固定SHA，路径或查询污染在第三次网络请求前拒绝',async()=>{
 for(const sha of ['../../outside','abc?redirect=https://example.com','https://example.com']){
  const f=fixture();const fetchFn=vi.fn(async url=>({ok:true,json:async()=>String(url).includes('/git/commits/')?{sha:'a'.repeat(40),tree:{sha:'b'.repeat(40)}}:{sha:'b'.repeat(40),truncated:false,tree:[{path:input().source_path,type:'blob',mode:'100644',sha}]}}));
  await expect(registerWorkflowSource(f.pool,input(),{fetchFn,resolveToken:async()=> 'test-only'})).rejects.toMatchObject({code:'WORKFLOW_SOURCE_GIT_REFERENCE_INVALID'});
  expect(fetchFn).toHaveBeenCalledTimes(2);expect(f.pool.connect).not.toHaveBeenCalled();
 }
});

const centralRequest = () => ({
 ...input(), source_repo:'perfectuser21/zenithjoy-skills', source_capability:'douyin_inbox_review',
 source_path:'distribution/workflows/douyin_inbox_review.json', source_workflow:'douyin-inbox-review',
});
function centralFixture() {
 const request=centralRequest();
 const key=request.source_capability, repo=request.source_repo, revision=request.revision;
 const document={version:1,contract_key:key,brain_workflow_key:key,workflow:request.source_workflow,capability:'keyword_acquisition',activities:[{key:'review'}]};
 const workflow={key,workflow:key,contract_source:{repo,revision,path:request.source_path,digest:'sha256:'+'b'.repeat(64)}};
 const bundle={repo,revision,workflows:[workflow]};
 return {...fixture({key,capability_code:document.capability}),request,proof:{document,workflow,bundle}};
}
it('中央合同由固定包确认仓库，登记回读提交与合同摘要，保留原始 JSON',async()=>{
 const {pool,request,proof,row}=centralFixture();
 readCentralWorkflow.mockResolvedValueOnce(proof);
 const receipt=await registerWorkflowSource(pool,request);
 expect(readCentralWorkflow).toHaveBeenCalledWith(request.source_capability,request.revision,expect.anything());
 expect(receipt).toMatchObject({source_repo:request.source_repo,source_path:request.source_path,source_workflow:request.source_workflow,
  source_capability:request.source_capability,source_commit:request.revision,contract_sha256:'b'.repeat(64),contract_sync_revision:1,readback_verified:true});
 expect(row).toMatchObject({key:'douyin_inbox_review',source_repo:request.source_repo,status:'active'});
 expect(proof.document).not.toHaveProperty('source_repo');
});
it.each([
 {source_repo:'other/zenithjoy-skills'}, {source_path:'product-map/contracts/douyin_inbox_review.yaml'},
 {source_path:'distribution/workflows/other.json'}, {source_capability:'../other'}, {revision:'main'}, {revision:['a'.repeat(40)]},
 {source_capability:'sample-flow',source_path:'distribution/workflows/sample-flow.json',source_workflow:'sample-flow'},
 {source_workflow:'douyin_inbox_review'},
 {readArtifact:'local'}, {source_repo:'perfectuser21/zenithjoy-workspace'},
])('拒绝非法来源或可变版本 %j',async change=>{
 const {pool,request}=centralFixture();
 await expect(registerWorkflowSource(pool,{...request,...change})).rejects.toMatchObject({code:'WORKFLOW_SOURCE_INPUT_INVALID',status:400});
 expect(pool.connect).not.toHaveBeenCalled();
});
it.each([
 ['bundle','repo','fake/repo'], ['bundle','revision','b'.repeat(40)],
 ['source','repo','fake/repo'], ['source','revision','b'.repeat(40)], ['source','path','other.json'], ['source','digest','b'.repeat(64)],
 ['workflow','key','other'], ['workflow','workflow','other'], ['document','contract_key','other'],
 ['document','capability_id',id], ['document','version',2], ['document','capability',null], ['document','activities',[]],
 ['document','brain_workflow_key','other'], ['document','workflow','other'], ['document','source_repo','fake/repo'],
])('中央包 %s.%s 身份冲突，事务前拒绝',async (object,field,value)=>{
 const {pool,request,proof}=centralFixture();
 const part=object==='source'?proof.workflow.contract_source:proof[object];
 part[field]=value;
 readCentralWorkflow.mockResolvedValueOnce(proof);
 await expect(registerWorkflowSource(pool,request)).rejects.toMatchObject({code:'WORKFLOW_SOURCE_CONTRACT_IDENTITY_INVALID',status:409});
 expect(pool.connect).not.toHaveBeenCalled();
});
it('中央提交未发布时不回退到 Workspace 读取器',async()=>{
 const {pool,request}=centralFixture(),readContract=vi.fn();
 const error=Object.assign(Error('未发布'),{status:409});
 readCentralWorkflow.mockRejectedValueOnce(error);
 await expect(registerWorkflowSource(pool,request,{readContract})).rejects.toBe(error);
 expect(readContract).not.toHaveBeenCalled();
 expect(pool.connect).not.toHaveBeenCalled();
});
it.each([
 [{source_repo:input().source_repo},'WORKFLOW_SOURCE_CAS_CONFLICT'],
 [{contract_sync_revision:1},'WORKFLOW_SOURCE_CAS_CONFLICT'],
 [{capability_code:'other'},'WORKFLOW_SOURCE_OWNER_CONFLICT'],
 [{status:'retired'},'WORKFLOW_SOURCE_OWNER_CONFLICT'],
])('中央登记复用原 CAS 和归属检查 %j',async (changed,code)=>{
 const {pool,request,proof,row}=centralFixture();
 Object.assign(row,changed);
 readCentralWorkflow.mockResolvedValueOnce(proof);
 await expect(registerWorkflowSource(pool,request)).rejects.toMatchObject({code});
 expect(row.source_path).toBeNull();
});
