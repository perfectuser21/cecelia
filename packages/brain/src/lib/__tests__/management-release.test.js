import {it,expect} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import {createRelease} from '../release-index.js';
import {prepareDefinitionFreeze} from '../../workflow-authoring/freeze.js';
import {definitionDigest} from '../../workflow-authoring/contracts.js';

const repo='perfectuser21/zenithjoy-skills',revision='a'.repeat(40),tree='b'.repeat(40);
const protocol='definition-freeze-v1';
const skill=name=>'---\nname: '+name+'\nversion: 1.0.0\n---\n只读核查原件';
function gitFiles(files){
  const blobs={},entries=[];
  for(const [path,content] of Object.entries(files)){
    const bytes=Buffer.from(content);
    const sha=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    entries.push({path,sha,type:'blob',mode:'100644'});
    blobs['git/blobs/'+sha]={sha,size:bytes.length,content:bytes.toString('base64'),encoding:'base64'};
  }
  return {...blobs,['git/commits/'+revision]:{sha:revision,tree:{sha:tree}},
    ['git/trees/'+tree+'?recursive=1']:{sha:tree,tree:entries,truncated:false}};
}

async function fixture(changeDefinition=()=>{}){
  const source={repo,ref:'review-cases/workflow.json',revision};
  const activity_id=randomUUID(),workflow_id=randomUUID(),taskId=randomUUID(),validationId=randomUUID();
  const slot={key:'read',activity_id,executor_kind:'agent',mutation_intent:'none',side_effects:'none',validation:{kind:'independent'},
    acceptance:['从原件核对结果'],implementation:{kind:'skill',repo,path:'review-cases/SKILL.md',ref:'review-cases/SKILL.md',
      revision:'contract',version:'1.0.0',skill_id:randomUUID()}};
  const doc={workflow_id,key:'review_cases',version:'1.0.0',capability_id:randomUUID(),
    runtime:{transport:'codex-bridge'},activities:[slot]};
  changeDefinition(doc);
  const definition={...doc,source},definition_sha256=definitionDigest(definition);
  const files={[source.ref]:JSON.stringify(doc),'review-cases/SKILL.md':skill('review-cases'),'run-verify/SKILL.md':skill('run-verify')};
  const {bindings}=await prepareDefinitionFreeze(definition,{readFile:async s=>files[s.path]});
  const version=payload=>({id:randomUUID(),source_repo:repo,source_commit:revision,source_path:source.ref,payload,
    payload_sha256:definitionDigest({source:{repo,path:source.ref,commit:revision},payload}),contract_sha256:definitionDigest(payload.contract)});
  const activity={activity_id,...version({activity_id,registration_protocol:protocol,steps:[],resources:{},
    implementation_bindings:bindings.get(slot.key),contract:{...slot,workflow_authoring:{workflow_key:doc.key,source,runtime:doc.runtime}}})};
  const workflow={workflow_id,...version({workflow_id,registration_protocol:protocol,key:doc.key,capability_id:doc.capability_id,
    contract:definition,activities:[{reference_id:randomUUID(),activity_id,activity_version_id:activity.id,slot_key:slot.key,sequence_no:1}]})};
  const validation={actor:'核验方',verdict:'PASS',authoring_task_id:taskId,definition_sha256,evidence_refs:['ledger:readback'],activity_keys:[slot.key]};
  const verify={validation_task_id:validationId,validation:structuredClone(validation)};
  const register={task_id:taskId,registration_protocol:protocol,key:doc.key,version:doc.version,status:'active',workflow_id,
    current_definition_version_id:workflow.id,activity_ids:[activity_id],readback_verified:true,definition_sha256};
  const outputs={intake:{workflow_id},reuse:{},compose:{definition,definition_sha256},build:{implementation_task_ids:[randomUUID()]},verify,register};
  const state={stage:'completed',request:{actor:'编写方',registration_protocol:protocol,workflow_id},outputs,
    receipts:Object.entries(outputs).map(([stage,output])=>({stage,output}))};
  const author={id:taskId,status:'completed',payload:{source:'workflow-authoring',tenant_id:'default',workflow_authoring:true},result:{workflow_authoring:state}};
  const verifier={id:validationId,status:'completed',payload:{tenant_id:'default'},result:{workflow_validation:validation}};
  const repository={id:17,full_name:repo};
  const run={id:101,repository,head_repository:repository,head_sha:revision,head_branch:'main',event:'push',run_attempt:1,
    path:'.github/workflows/lint-skills.yml',status:'completed',conclusion:'success'};
  const job={id:501,name:'lint-skills',run_id:run.id,run_attempt:1,head_sha:revision,status:'completed',conclusion:'success',
    steps:['回读独立核验版本并实测中央工作流包','工作流组装与活动独立验收','管理技能同版更新、实载读回与回退'].map((name,i)=>
      ({name,number:i+1,status:'completed',conclusion:'success'}))};
  const report={protocol:'management_release_verification_v1',source:{repo,head_revision:revision},authoring_task_ids:[taskId]};
  const input={release_key:'management-release',environment:'production',target:'us-mac-m4/management',actor:'发布者',
    workflows:[{workflow_definition_version_id:workflow.id,payload_sha256:workflow.payload_sha256}],
    components:[{kind:'repo',repo,revision},...bindings.get(slot.key).map(({kind,path,digest})=>({kind,path,repo,revision,digest}))],
    ci_evidence:[{report,receipt:{run_id:run.id},evidence_ref:'https://github.com/'+repo+'/actions/runs/'+run.id}]};
  let held=false;
  const db={connect:async()=>{held=true;return db;},release(){held=false;},query:async(sql,args)=>{
    if(/^(BEGIN|ROLLBACK|COMMIT|LOCK TABLE|SELECT set_config|SELECT pg_advisory|SELECT \* FROM release_versions)/.test(sql))return {rows:[]};
    if(sql.includes('FROM workflow_definition_versions'))return {rows:[structuredClone(workflow)]};
    if(sql.includes('FROM activity_definition_versions'))return {rows:[structuredClone(activity)]};
    if(sql.includes('FROM enabler_calls'))return {rows:[]};
    if(sql.includes('FROM tasks'))return {rows:[author,verifier].filter(t=>[args[0]].flat().includes(t.id)).map(t=>structuredClone(t))};
    if(sql.includes('INSERT INTO release_versions'))return {rows:[{id:randomUUID(),payload:args[6]}]};
    throw Error('未知查询 '+sql);
  }};
  const requests=[];
  const submit=()=>createRelease(db,input,{resolveToken:async()=>'fixture',fetchFn:async(url,options)=>{
    expect(held).toBe(false);expect(options.redirect).toBe('error');
    const prefix='https://api.github.com/repos/'+repo+'/';
    expect(url.startsWith(prefix)).toBe(true);
    const path=url.slice(prefix.length);requests.push(path);
    const body=path.startsWith('actions/workflows/lint-skills.yml/runs?')?{total_count:1,workflow_runs:[run]}:
      path.startsWith('actions/runs/101/jobs?')?{total_count:1,jobs:[job]}:gitFiles(files)[path];
    return {ok:Boolean(body),json:async()=>structuredClone(body)};
  }});
  return {submit,requests,run,job,author,verifier,workflow,activity,input,files};
}

it('原发布入口在事务外重读 Git 和主线 CI，按同单独验登记正式只读版本',async()=>{
  const f=await fixture();
  const {release}=await f.submit();
  expect(release.payload.verification).toMatchObject({status:'verified',gaps:[]});
  expect(release.payload.management_verification).toMatchObject({run_id:101,job_id:501});
  expect(f.requests).toContain('git/commits/'+revision);
});

it.each([
  ['冒充 CI PASS',f=>f.input.ci_evidence[0].receipt.verdict='PASS'],
  ['专属目标改用其他报告',f=>f.input.ci_evidence[0].report.protocol='implementation_ci_gate'],
  ['专属目标不提交证据',f=>f.input.ci_evidence=[]],
  ['借用另一仓的成功链接',f=>f.input.ci_evidence[0].evidence_ref='https://example.com/runs/101'],
  ['错 run',f=>f.input.ci_evidence[0].receipt.run_id++],
  ['错误目标',f=>f.input.target='us-mac-m4'],
  ['错误环境',f=>f.input.environment='staging'],
  ['非主线',f=>f.run.head_branch='topic'],
  ['错误仓库',f=>f.run.head_repository={...f.run.repository,id:18}],
  ['错误工作流',f=>f.run.path='.github/workflows/test.yml'],
  ['工作流失败',f=>f.run.conclusion='failure'],
  ['借用旧尝试',f=>f.job.run_attempt++],
  ['核验步骤未执行',f=>f.job.steps[1].conclusion='skipped'],
  ['借用其他提交的任务',f=>f.job.head_sha='c'.repeat(40)],
  ['复用同名不同状态的步骤',f=>f.job.steps.push({...f.job.steps[1],conclusion:'failure'})],
  ['安装回归缺失',f=>f.job.steps.pop()],
  ['用别的 Git 文本',f=>f.files['run-verify/SKILL.md']+='\n改变'],
  ['工作流定义改动',f=>f.files['review-cases/workflow.json']='{}'],
  ['缺执行身份',f=>f.author.result.workflow_authoring.outputs.register.readback_verified=false],
  ['验证记录失效',f=>f.verifier.status='failed'],
  ['验收被替换',f=>f.verifier.result.workflow_validation.definition_sha256='0'.repeat(64)],
  ['另租户的验收',f=>f.verifier.payload.tenant_id='other'],
  ['借用另单核验',f=>f.verifier.result.workflow_validation.authoring_task_id=randomUUID()],
  ['执行者自验',f=>f.author.result.workflow_authoring.request.actor='核验方'],
  ['冻结绑定和请求组件一同被替换',f=>{
    const binding=f.activity.payload.implementation_bindings[1];
    binding.digest=f.input.components[2].digest='sha256:'+'0'.repeat(64);
    const source={repo,path:f.activity.source_path,commit:revision};
    f.activity.payload_sha256=definitionDigest({source,payload:f.activity.payload});
  }],
  ['多余仓库',f=>f.input.components.push({kind:'repo',repo:'other/other',revision})],
])('不能从 %s 取得发布资格',async(_,mutate)=>{
  const f=await fixture();
  mutate(f);
  await expect(f.submit()).rejects.toMatchObject({code:'RELEASE_MANAGEMENT_UNVERIFIED'});
});

it.each([
  ['有写入意图',d=>d.activities[0].mutation_intent='write'],
  ['未声明独立核验',d=>delete d.activities[0].validation],
  ['有资源依赖',d=>d.activities[0].resources={device:true}],
])('即使原件与冻结一致也不接收%s的定义',async(_,change)=>{
  const f=await fixture(change);
  await expect(f.submit()).rejects.toMatchObject({code:'RELEASE_MANAGEMENT_UNVERIFIED'});
});
