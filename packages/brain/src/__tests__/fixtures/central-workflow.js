import {createHash,randomUUID} from 'node:crypto';

const hash=data=>createHash('sha256').update(data).digest('hex');
const canonical=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);

export function centralFixture(revision='a'.repeat(40),{key='sample_flow',slot='inspect',owner}={}){
  const repo='perfectuser21/zenithjoy-skills',version='1.2.3';
  const workflowName=key.replaceAll('_','-'),skillName='sample-'+slot;
  const root='services/phone-adb-controller/',base=root+'skills/',profilePath=root+'registered-activity/profiles/'+key+'.json';
  const workflowPath=base+workflowName+'/SKILL.md',skill=base+skillName+'/SKILL.md';
  const manifest=base+workflowName+'/references/activity-methods.json',contractPath='distribution/workflows/'+key+'.json';
  const files=new Map(),origins={},components=[{kind:'repo',repo,revision}],catalog=[];
  function put(path,value,kind='code',rev=revision){
    const bytes=Buffer.from(typeof value==='string'?value:JSON.stringify(value));
    const sha256=hash(bytes),digest='sha256:'+sha256,source=kind==='skill'?'business-skills/zenithjoy/'+path:path;
    if(kind==='skill')catalog.push({source,path,sha256,mode:'100644'});
    origins[revision+':'+path]={repo,revision:rev,path:source,digest};
    files.set(path,bytes);
    const b={kind,repo,revision,path,digest};components.push(b);return b;
  }
  const workflow_agent={workflow_skill:workflowPath,support_files:[manifest]};
  const on_status={done:'next',empty:'stop',needs_review:'pause',failed:'stop',partial:'stop',retry:'pause'};
  const model='gpt-6.1-terra',goal='读取样本并核对结果',protocol='commander-foundation-v1';
  const registration={id:randomUUID(),capability_id:randomUUID(),key,capability_code:'sample',source_repo:repo,source_capability:key,
    source_workflow:workflowName,source_path:contractPath,status:'active',contract_sync_revision:1};
  const budget={max_duration_s:60,heartbeat_s:5},failure={empty_ok:[],retryable:[],fatal:[],needs_human:{cases:[]}};
  const method={phase:'source',entry:'host.mjs',protocol:'json-stdio-v1',executor_kind:'agent'};
  const runtime={kind:protocol,timeout_ms:60000,input_schema:{type:'object',properties:{},additionalProperties:false}};
  const document={version:1,workflow:registration.source_workflow,name:goal,brain_workflow_key:key,capability:'sample',contract_key:key,
    runtime,implementation:{foundation_registration:{protocol,profile:profilePath,workflow_agent,goal,model,on_status}},
    activities:[{key:slot,name:'核对',version,order:1,budget,failure,runtime:method,execution:{primary_kind:'agent'},
      steps:[{key:'read',order:1,name:'读取',dod:{readback:{type:'record'}},implementation:{status:'implemented',ref:skill}}]}]};
  const row={activity_ref:key+'.'+slot,skill_name:skillName,skill_version:version,skill_path:skill};
  const rows=[row],slots=[slot];
  if(owner){
    const {activity_version:_,...shared}=owner.workflow.activities[0];
    document.activities.push({ref:shared.activity_ref});
    put(owner.registration.source_path,owner.document);
    rows.push(shared);
    slots.push(owner.document.activities[0].key);
  }
  put(contractPath,document);
  const contract_source=origins[revision+':'+contractPath];
  const entry='workflow-verification/scripts/local.mjs#runActivity';
  const verification={key:'verification',skill:'workflow-verification',entry,instances:[{key:'verify_final',activity_key:'verification',
    after:slots.at(-1),scope:slots,criteria:goal,evidence:'比对原件',input_mapping:Object.fromEntries(
      ['order','delivery','readback','review'].map(k=>[k,'$input.verify_final_'+k]))}]};
  const md=(name,metadata)=>'---\n'+JSON.stringify({name,metadata:{version,...metadata}})+'\n---\n样本\n';
  const bindings=[put(workflowPath,md(workflowName,{document_role:'workflow-index',support_files:[manifest]}),'skill'),
    put(manifest,{workflow_key:key,activities:rows,verification},'skill'),
    put(skill,md(skillName,{activity_ref:row.activity_ref,activity_version:version,method_role:'single-activity',
      primary_execution:'agent-v1',instruction_dependencies:'self-contained',support_files:[]}),'skill')];
  if(owner){
    const path=rows[1].skill_path;
    bindings.push(put(path,owner.files.get(path).toString('utf8'),'skill'));
  }
  bindings.sort((a,b)=>a.path===b.path?0:a.path<b.path?-1:1);
  put('distribution/catalog.json',{version:1,profiles:{zenithjoy:{files:catalog}}});
  const pin='c'.repeat(40);
  const verification_files=['workflow-verification/scripts/local.mjs','workflow-verification/scripts/originals.mjs',
    'activity-authoring/scripts/definition.mjs','activity-authoring/scripts/activity.mjs'].map(path=>put(path,path===entry.split('#')[0]?"export const verificationVersion = '2.6.0';":'// '+path,'code',pin));
  const checks={revision:pin,files:Object.fromEntries(verification_files.map(b=>[b.path,b.digest.slice(7)]))};
  put('distribution/verification-source.json',checks);
  const profile={schema_version:1,contract:{workflow:key,goal,activities:slots.map((key,i)=>({key,order:i+1,budget,failure,runtime:{...method,on_status}}))},
    profile:{commander:{provider:'codex',model},workflow_agent,skill_source:{repository:repo,revision},
      files:Object.fromEntries(bindings.map(b=>[b.path,b.digest.slice(7)])),skill_runtime:{activities:Object.fromEntries(slots.map((key,i)=>[key,{skill:rows[i].skill_path}]))}}};
  const ref=put(profilePath,profile);
  origins[revision+':'+profilePath]={kind:'derived',from:contract_source,digest:ref.digest};
  const workflow={key,workflow:key,version,contract_source,workflow_skill:{name:workflowName,version,path:workflowPath},
    activities:rows.map(r=>({...r,activity_version:version})),implementation_bindings:[ref,...bindings],definition_bindings:[ref,...bindings],
    runtime:{...runtime,profile_ref:{repo,revision,path:profilePath,digest:ref.digest}},verification,
    verification_files,verification_source:{...checks,repo,entry,version:'2.6.0'},shared_capabilities:Object.fromEntries(slots.map(k=>[k,[]]))};
  const bundle={schema:'workflow-foundation-bundle/v1',status:'built_not_registered',repo,revision,workflows:[workflow],
    source_origins:origins,components};
  const seal=()=>{delete bundle.digest;bundle.digest='sha256:'+hash(canonical(bundle));};
  seal();
  const readArtifact=async()=>new Map([[key+'/bundle.json',Buffer.from(JSON.stringify(bundle))],
    ...Array.from(files,([p,b])=>[key+'/'+repo+'/'+revision+'/'+p,b])]);
  return {key,revision,document,workflow,bundle,files,readArtifact,registration,seal};
}

export function sharedCentralFixture(revision){
  const owner=centralFixture(revision,{key:'shared_flow',slot:'prepare'});
  owner.registration.status='retired';
  const consumer=centralFixture(revision,{owner});
  consumer.registration.capability_id=owner.registration.capability_id;
  const readArtifact=async()=>new Map([...await consumer.readArtifact(),...await owner.readArtifact()]);
  return {consumer,owner,readArtifact};
}
