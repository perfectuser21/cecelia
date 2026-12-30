import {createHash} from 'node:crypto';
import {it, expect, vi, afterEach} from 'vitest';
import {prepareDefinitionFreeze} from './freeze.js';
import {compileInvocation} from '../orchestrator/invocation-plan.js';
import {createSkillEnvelope} from '../orchestrator/skill-activity-adapter.js';
import {validateAuthoringAdapterConfig} from './ci-adapter.js';
import {readFixedGitFile} from './fixed-git-source.js';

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
