import {createHash} from 'node:crypto';
import {it, expect, vi, afterEach} from 'vitest';
import {prepareDefinitionFreeze} from './freeze.js';
import {compileInvocation} from '../orchestrator/invocation-plan.js';
import {createSkillEnvelope} from '../orchestrator/skill-activity-adapter.js';
import {validateAuthoringAdapterConfig} from './ci-adapter.js';
import {readFixedGitFile} from './fixed-git-source.js';
import {definitionDigest} from './contracts.js';
import {resolveInvocation} from '../invocations/resolve.js';

vi.mock('../github-credentials.js',()=>({resolveGitHubToken:async()=> 'test'}));
afterEach(()=>vi.unstubAllGlobals());

const repo='perfectuser21/zenithjoy-skills',revision='a'.repeat(40);
const schema={type:'object',required:['text'],properties:{text:{type:'string'}}};
const skillId='11111111-1111-4111-8111-111111111111';
const skill=name=>'---\nname: '+name+'\nmetadata:\n  version: "1.2.3"\n---\n逐项核验\n';
function definition(){
  const slot=(key,name)=>({key,executor_kind:'agent',acceptance:['逐项核验'],mutation_intent:'none',
    input_schema:schema,output_schema:schema,input_mapping:{text:'$input.text'},
    implementation:{kind:'skill',skill_id:skillId,repo,path:name+'/SKILL.md',ref:name+'/SKILL.md#'+key,revision:'contract',version:'1.2.3'}});
  return {key:'review_cases',version:'1.0.0',source:{repo,ref:'review-cases/workflow.json',revision},
    runtime:{transport:'codex-bridge'},input_schema:schema,output_schema:schema,output_mapping:{text:'$activity.verify.text'},
    activities:[slot('read','review-cases'),slot('verify','cross-check')]};
}
function files({source,...doc}){
  return {[source.ref]:JSON.stringify(doc),'review-cases/SKILL.md':skill('review-cases'),'cross-check/SKILL.md':skill('cross-check')};
}
const digest=content=>createHash('sha256').update(content).digest('hex');
function gitApi(repositories){
  const responses=new Map();
  for(const [repository,{sha,files}] of Object.entries(repositories)){
    const prefix='https://api.github.com/repos/'+repository+'/git/';
    const tree='c'.repeat(40),entries=[];
    for(const [path,text] of Object.entries(files)){
      const bytes=Buffer.from(text);
      const blob=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
      entries.push({path,sha:blob,mode:'100644',type:'blob'});
      responses.set(prefix+'blobs/'+blob,{sha:blob,size:bytes.length,encoding:'base64',content:bytes.toString('base64')});
    }
    responses.set(prefix+'commits/'+sha,{sha,tree:{sha:tree}});
    responses.set(prefix+'trees/'+tree+'?recursive=1',{sha:tree,tree:entries,truncated:false});
  }
  const fetchFn=vi.fn(async url=>({ok:responses.has(url),json:async()=>responses.get(url)}));
  vi.stubGlobal('fetch',fetchFn);
  return {fetchFn,resolveToken:async()=> 'test'};
}
function envelope(d,options){
  const input={text:'原件'};
  const plan=compileInvocation(d,{skills:[{id:skillId,status:'active'}]},{input});
  expect(plan.gaps).toEqual([]);
  return createSkillEnvelope({plan,input,target:{kind:'workflow'},input_sha256:'a'.repeat(64),tenant_id:'default'},options);
}

it('固定中央工作流按同一提交冻结并调用自身及另一根目录技能',async()=>{
  const d=definition(),options=gitApi({[repo]:{sha:revision,files:files(d)}});
  const proof=await prepareDefinitionFreeze(d,options);
  const result=await envelope(d,options);
  for(const [i,name] of ['review-cases','cross-check'].entries()){
    const path=name+'/SKILL.md',sha256=digest(skill(name));
    expect(proof.bindings.get(d.activities[i].key)).toMatchObject([{repo,path,revision,status:'verified',digest:'sha256:'+sha256}]);
    expect(result.activities[i]).toMatchObject({skill_content:skill(name),skill_sha256:sha256,skill_name:name,skill_version:'1.2.3'});
  }
});

it('调用只使用固定中央文档声明的实现，拒绝未声明的同仓技能',async()=>{
  const d=definition(),options=gitApi({[repo]:{sha:revision,files:files(d)}});
  expect((await envelope(d,options)).activities[0].skill_content).toBe(skill('review-cases'));
  d.activities[0].implementation=d.activities[1].implementation;
  await expect(envelope(d,options)).rejects.toThrow();
});

it('CI 接收中央冻结来源，普通 Git 文件入口仍拒绝中央仓',async()=>{
  expect(validateAuthoringAdapterConfig({definition_protocol:'definition-freeze-v1',source_repo:repo,workflow_keys:['review_cases']})).toBe(true);
  const options=gitApi({});
  await expect(readFixedGitFile({repo,path:'review-cases/SKILL.md',revision},options)).rejects.toThrow();
  expect(options.fetchFn).not.toHaveBeenCalled();
});

it('原业务仓存在分发锁时调用核对中央目录，不使用同名残留文件',async()=>{
  const business='perfectuser21/cecelia',d=definition(),path='review-cases/SKILL.md',sha='b'.repeat(40);
  d.source.repo=business;
  d.activities.length=1;
  d.output_mapping={text:'$activity.read.text'};
  Object.assign(d.activities[0].implementation,{repo:business,path});
  const lock={version:1,repository:repo,profile:'cecelia',revision:sha,loader_sha256:'a'.repeat(64)};
  const row={path,source:'review-cases/SKILL.md',sha256:digest(skill('review-cases'))};
  const catalog={version:1,profiles:{cecelia:{files:[row]}}};
  const options=gitApi({
    [business]:{sha:revision,files:{[path]:skill('review-cases')+'旧版','.skills-source.json':JSON.stringify(lock)}},
    [repo]:{sha,files:{'distribution/catalog.json':JSON.stringify(catalog),[row.source]:skill('review-cases')}},
  });
  expect((await envelope(d,options)).activities[0].skill_content).toBe(skill('review-cases'));
});

function frozenCatalog(d){
  const ids=Array.from({length:6},(_,i)=>'00000000-0000-4000-8000-00000000000'+i);
  const fixed={source_repo:d.source.repo,source_path:d.source.ref,source_commit:d.source.revision};
  const meta={source:d.source,workflow_key:d.key,runtime:d.runtime};
  const activities=d.activities.map((slot,i)=>({
    ...fixed,id:ids[i+1],activity_id:ids[i+3],payload:{activity_id:ids[i+3],contract:{...slot,workflow_authoring:meta}},
  }));
  const workflow={...fixed,id:ids[0],workflow_id:ids[5],payload:{workflow_id:ids[5],contract:d,
    activities:activities.map((a,i)=>({slot_key:d.activities[i].key,activity_id:a.activity_id,activity_version_id:a.id}))}};
  const db={query:async(sql,args)=>{
    if(sql.includes('FROM workflow_definition_versions'))return {rows:[workflow]};
    if(sql.includes('FROM activity_definition_versions'))return {rows:activities.filter(a=>[args[0]].flat().includes(a.id))};
    if(sql.includes('FROM skill_registry'))return {rows:[{id:skillId,status:'active'}]};
    if(sql.includes('FROM release_versions'))return {rows:[]};
    throw Error('未知测试查询 '+sql);
  }};
  return {db,workflow,activities};
}

it.each(['workflow','activity'])('正式 %s 按冻结版本核验原件，缺发布实证继续拦截',async kind=>{
  const d=definition();
  d.activities[1].input_mapping.text='$activity.read.text';
  const {db,workflow,activities}=frozenCatalog(d);
  const options=gitApi({[repo]:{sha:revision,files:files(d)}});
  const selected=kind==='workflow'?workflow:activities[0];
  const target={kind,id:selected[kind+'_id'],definition_version_id:selected.id};
  const result=await resolveInvocation(db,{target,input:{text:'原件'},mode:'released'},'default',
    {...options,probeRuntime:async()=>({ready:true})});
  expect(result.gaps).toEqual([{code:'verified_release_missing'}]);
  expect(result.readiness).toBe('blocked');
  const check=result.envelope.activities.at(-1);
  expect(check.skill_content).toBe(skill(kind==='workflow'?'cross-check':'review-cases'));
  expect(check.input_mapping.text).toBe(kind==='workflow'?'$activity.read.text':'$input.text');
});

it('有必需上游交件的冻结活动不能用单次直接输入替代证据',async()=>{
  const d=definition();
  d.activities[1].input_mapping.text='$activity.read.text';
  const {db,activities}=frozenCatalog(d);
  const options=gitApi({[repo]:{sha:revision,files:files(d)}});
  const target={kind:'activity',id:activities[1].activity_id,definition_version_id:activities[1].id};
  const result=await resolveInvocation(db,{target,input:{text:'无上游证据'},mode:'released'},'default',
    {...options,probeRuntime:async()=>({ready:true})});
  expect(result.gaps).toContainEqual(expect.objectContaining({code:'input_mapping_invalid'}));
  expect(result.envelope).toBeNull();
});


it.each([
  ['目录与定义键不符',d=>{d.source.ref='other/workflow.json';}],
  ['非固定提交',d=>{d.source.revision='main';}],
  ['任意代码',d=>{d.activities[0].implementation.kind='code';}],
  ['任意文件',d=>{d.activities[0].implementation.path='review-cases/scripts/check.mjs';}],
  ['嵌套技能',d=>{d.activities[0].implementation.path='misc/review-cases/SKILL.md';}],
  ['异仓',d=>{d.activities[0].implementation.repo='perfectuser21/cecelia';}],
  ['异提交',d=>{d.activities[0].implementation.revision='b'.repeat(40);}],
  ['附带代码',d=>{d.activities[0].implementation_bindings=[{kind:'code',path:'check.mjs'}];}],
  ['伪造派生来源',d=>{d.activities[0].implementation.resolved_source=d.source;}],
])('中央定义拒绝%s，不读取越界来源',async(_case,change)=>{
  const d=definition();change(d);
  const readFile=vi.fn();
  await expect(prepareDefinitionFreeze(d,{readFile})).rejects.toMatchObject({code:'definition_source_invalid'});
  expect(readFile).not.toHaveBeenCalled();
});

it.each([
  ['技能名',d=>skill('other')],
  ['版本',d=>skill('review-cases').replace('1.2.3','1.2.4')],
  ['摘要',d=>{d.activities[0].implementation.digest='sha256:'+'0'.repeat(64);return skill('review-cases');}],
])('冻结和调用都拒绝与声明不符的%s',async(_case,change)=>{
  const d=definition(),content=change(d);
  const options=gitApi({[repo]:{sha:revision,files:{...files(d),'review-cases/SKILL.md':content}}});
  await expect(prepareDefinitionFreeze(d,options)).rejects.toThrow();
  await expect(envelope(d,options)).rejects.toThrow();
});

it('中央定义仍保留登记写入边界，纯技能调用拒绝写入',async()=>{
  const d=definition();
  d.activities[1].mutation_intent='write';
  const options=gitApi({[repo]:{sha:revision,files:files(d)}});
  expect((await prepareDefinitionFreeze(d,options)).bindings.size).toBe(2);
  const plan=compileInvocation(d,{skills:[{id:skillId,status:'active'}]},{input:{text:'原件'}});
  expect(plan.gaps).toContainEqual({code:'mutation_unsupported',activity_key:'verify'});
});

it('旧业务树无分发锁时直接读取原件，锁损坏时禁止退回同名文件',async()=>{
  const business='perfectuser21/zenithjoy-workspace',d=definition();
  d.source.repo=business;
  const legacy=files(d);
  for(const a of d.activities)a.implementation.repo=business;
  const options=gitApi({[business]:{sha:revision,files:legacy}});
  expect((await envelope(d,options)).activities[0].skill_content).toBe(skill('review-cases'));
  const corrupt=gitApi({[business]:{sha:revision,files:{...legacy,'.skills-source.json':'{}'}}});
  await expect(envelope(d,corrupt)).rejects.toMatchObject({code:'definition_source_invalid'});
});

async function candidate({change=()=>{},transport=true,slot=false,wrongOwner=false,whole=false,wrongIntake=false}={}){
  const d=definition(),taskId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  d.workflow_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  d.activities[1].activity_id='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  d.activities[1].input_mapping.text='$activity.read.text';
  if(!transport)delete d.runtime.transport;
  const options=gitApi({[repo]:{sha:revision,files:files(d)}});
  change(d);
  const request={workflow_id:wrongOwner?taskId:d.workflow_id};
  const intake={workflow_id:wrongIntake?taskId:request.workflow_id};
  const task={id:taskId,status:'in_progress',payload:{workflow_authoring:true},
    result:{workflow_authoring:{request,outputs:{intake,compose:{definition:d}}}}};
  const db={query:async sql=>{
    if(sql.includes('FROM tasks'))return {rows:[task]};
    if(sql.includes('FROM skill_registry'))return {rows:[{id:skillId,status:'active'}]};
    throw Error('未知测试查询 '+sql);
  }};
  const target=whole?{kind:'workflow',id:request.workflow_id}
    :{kind:'activity',...(slot?{id:taskId,slot_key:'verify'}:{id:d.activities[1].activity_id})};
  return resolveInvocation(db,{mode:'candidate',authoring_task_id:taskId,compose_sha256:definitionDigest(d),
    target,input:{text:'上游原件'}},'default',{...options,probeRuntime:async()=>({ready:true})});
}

it.each([true,false])('候选整份原件相符时保留单活动直接输入，指定 slot=%s',async slot=>{
  const result=await candidate({slot});
  expect(result.readiness).toBe('ready');
  expect(result.envelope.activities).toMatchObject([{key:'verify',input_mapping:{text:'$input.text'}}]);
});

it('中央工作流和原单一致时可按原身份整调',async()=>{
  expect((await candidate({whole:true})).readiness).toBe('ready');
});

it.each([
  ['注入调度入口',{transport:false,change:d=>{d.runtime.transport='codex-bridge';}}],
  ['替换上游映射',{slot:true,change:d=>{d.activities[1].input_mapping.text='$input.text';}}],
  ['冒用工作流标识',{change:d=>{d.workflow_id=skillId;d.key='other';}}],
  ['替换活动之外的版本',{change:d=>{d.version='1.0.1';}}],
  ['原单和完整来源属于不同流程',{wrongOwner:true}],
  ['整调以另一流程的更新单调用原件',{whole:true,wrongOwner:true}],
  ['整调的需求确认与原件属于不同流程',{whole:true,wrongIntake:true}],
  ['单活动的需求确认与原件属于不同流程',{wrongIntake:true}],
])('中央候选拒绝%s',async(_case,options)=>{
  const result=await candidate(options);
  expect(result.readiness).toBe('blocked');
  expect(result.gaps).toContainEqual({code:'implementation_source_unverified'});
  expect(result.envelope).toBeNull();
});

it('核验角色和执行技能一同冻结，缺少独立原件不登记',async()=>{
  const d=definition(),path='run-verify/SKILL.md';
  d.activities[0].validation={kind:'independent'};
  const docs=files(d);
  const readFile=async s=>docs[s.path];
  await expect(prepareDefinitionFreeze(d,{readFile})).rejects.toThrow();
  docs[path]=skill('run-verify');
  const proof=await prepareDefinitionFreeze(d,{readFile});
  expect(proof.bindings.get('read')).toContainEqual(expect.objectContaining({
    field:'validation',repo,path,revision,status:'verified',digest:'sha256:'+digest(docs[path]),
  }));
  expect(proof.bindings.get('verify')).toHaveLength(1);
});

it('发布核对拒绝遗漏或更换冻结的独立核验原件',async()=>{
  const d=definition(),path='run-verify/SKILL.md';
  d.activities[0].validation={kind:'independent'};
  const {db,workflow}=frozenCatalog(d);
  const docs={...files(d),[path]:skill('run-verify')};
  const components=d.activities.map(a=>a.implementation.path).map(p=>({kind:'skill',path:p,repo,revision,digest:'sha256:'+digest(docs[p])}));
  const target={kind:'workflow',id:workflow.workflow_id,definition_version_id:workflow.id};
  const registration={workflow_definition_version_id:workflow.id};
  const proof={source:{head_revision:revision},registrations:[registration]};
  const release={id:skillId,environment:'production',target:'us-mac-m4/management',
    payload:{workflows:[workflow],components,management_verification:proof}};
  const reader={query:(sql,args)=>sql.includes('FROM release_versions')?{rows:[release]}:db.query(sql,args)};
  const gate=vi.spyOn(await import('../lib/release-index.js'),'getReleaseGate').mockResolvedValue({deployed:true});
  try{
    const run=()=>resolveInvocation(reader,{target,input:{text:'原件'},mode:'released'},'default',
      {readFile:async s=>docs[s.path],probeRuntime:async()=>({ready:true})});
    expect((await run()).gaps).toEqual([{code:'verified_release_missing'}]);
    components.push({kind:'skill',path,repo,revision,digest:'sha256:'+digest('wrong')});
    expect((await run()).gaps).toEqual([{code:'verified_release_missing'}]);
    components.at(-1).digest='sha256:'+digest(docs[path]);
    expect(await run()).toMatchObject({readiness:'ready',transport:'native-agent'});
    proof.source.head_revision='0'.repeat(40);
    expect((await run()).gaps).toEqual([{code:'verified_release_missing'}]);
    proof.source.head_revision=revision;
    registration.workflow_definition_version_id=skillId;
    expect((await run()).gaps).toEqual([{code:'verified_release_missing'}]);
    delete release.payload.management_verification;
    expect((await run()).gaps).toEqual([{code:'verified_release_missing'}]);
  }finally{gate.mockRestore();}
});
