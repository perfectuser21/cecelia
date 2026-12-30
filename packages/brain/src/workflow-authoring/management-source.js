import {isDeepStrictEqual as equal} from 'node:util';
import {CENTRAL_REPO} from '../lib/central-workflow-bundle.js';
import {validateImplementationBindings} from '../lib/implementation-bindings.js';
import {definitionDigest} from './contracts.js';
import {validateGitSource} from './fixed-git-source.js';

const skillPath=/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\/SKILL\.md$/;
const fail=message=>{throw Object.assign(Error(message),{code:'definition_source_invalid',status:422});};

export function managementPathMatches(key,path){
  return typeof key==='string' && /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/.test(key)
    && path===key.replaceAll('_','-')+'/workflow.json';
}

export function checkManagementDefinition(definition){
  const {source,key,activities}=definition;
  if(source?.repo!==CENTRAL_REPO||!managementPathMatches(key,source.ref)
    ||!Array.isArray(activities)||!activities.length)fail('中央工作流来源与定义不匹配');
  validateGitSource({repo:source.repo,path:source.ref,revision:source.revision},{central:true});
  for(const a of activities){
    const impl=a.implementation;
    if(a.reuse_activity_id||a.executor_kind!=='agent'||impl?.kind!=='skill'||impl.repo!==source.repo
      ||impl.revision!=='contract'||!skillPath.test(impl.path)||!impl.version||impl.resolved_source!==undefined
      ||[a,...(a.steps??[])].some(item=>item.runtime||item.implementation_bindings?.length||item.execution?.via
        ||(item!==a&&item.implementation)))fail('中央工作流只能绑定同提交的根目录技能');
  }
}

export async function verifyManagementSkill(activity,source,read){
  const bindings=await validateImplementationBindings(activity,({repo,path,revision})=>read({repo,path,revision}),source);
  if(bindings.length!==1||bindings[0].status!=='verified'||bindings[0].path!==bindings[0].name+'/SKILL.md')
    fail('中央技能名称或实现与固定来源不一致');
  return bindings;
}

export async function checkManagementPlan({plan,target,mode,compose_sha256,candidateWorkflowIds},read){
  const {source,activities}=plan;
  const document=JSON.parse(await read({repo:source.repo,path:source.ref,revision:source.revision}));
  if(Object.hasOwn(document,'source'))fail('中央定义文件不得自带来源');
  checkManagementDefinition({...document,source});
  if(candidateWorkflowIds?.some(id=>id!==document.workflow_id))fail('管理任务与中央工作流身份不符');
  const single=target.kind==='activity';
  if(single&&mode!=='released'){
    if(definitionDigest({...document,source})!==compose_sha256)fail('单活动所属候选与固定工作流不符');
  }else if(!single){
    const slots=document.activities.map((slot,i)=>activities[i]?.activity_id
      ? {...slot,reuse_activity_id:activities[i].activity_id,reuse_activity_definition_version_id:activities[i].definition_version_id}
      : slot);
    if(definitionDigest({...document,source,activities:slots})!==plan.definition_sha256)fail('调用定义与固定来源不符');
  }
  for(const a of activities){
    const {workflow_authoring:meta,...contract}=a.activity_contract;
    if(meta&&!equal(meta,{source,workflow_key:document.key,runtime:document.runtime}))fail('活动来源与工作流不一致');
    const matched=document.activities.some(slot=>{
      if(!single||meta)return slot.key===a.key&&equal(slot,contract);
      const {input_mapping:_mapping,...direct}=slot;
      return equal(direct,contract);
    });
    if(!matched||a.implementation?.revision!==source.revision||a.implementation.repo!==source.repo
      ||a.implementation.path!==contract.implementation.path)fail('调用活动与固定来源不符');
  }
}
