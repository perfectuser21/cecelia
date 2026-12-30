import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';

export const CENTRAL_REPO='perfectuser21/zenithjoy-skills';
const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const canonical=value=>JSON.stringify(value,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const commit=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const sessions=new WeakMap();
function need(value,reason){
  if(!value)throw Object.assign(Error('中央工作流包核对失败：'+reason),{code:'CENTRAL_BUNDLE_'+reason,status:422});
}
export const centralContractPath=key=>'distribution/workflows/'+key+'.json';

function readVersion(bytes){
  const matches=[...bytes.toString('utf8').matchAll(/^export const verificationVersion = '([0-9]+\.[0-9]+\.[0-9]+)';$/gm)];
  return matches.length===1?matches[0][1]:null;
}

function inspect(archive,key,revision){
  const repo=CENTRAL_REPO,root=key+'/'+repo+'/'+revision+'/';
  const receipt=archive.get(key+'/bundle.json');
  need(receipt,'MISSING');
  const bundle=JSON.parse(receipt.toString('utf8'));
  const {digest,...unsigned}=bundle;
  need(bundle.schema==='workflow-foundation-bundle/v1'&&bundle.status==='built_not_registered'
    &&bundle.repo===repo&&bundle.revision===revision&&bundle.workflows?.length===1
    &&digest===sha(canonical(unsigned)),'RECEIPT');
  const [workflow]=bundle.workflows;
  need(workflow.key===key&&workflow.workflow===key&&equal(bundle.components[0],{kind:'repo',repo,revision}),'IDENTITY');
  const byPath=new Map(),files=new Map();
  for(const item of bundle.components.slice(1)){
    const path=item.path,bytes=archive.get(root+path);
    need(item.repo===repo&&item.revision===revision&&['skill','code'].includes(item.kind)
      &&typeof path==='string'&&/^[a-zA-Z0-9_./-]+$/.test(path)&&!path.split('/').some(s=>!s||s==='.'||s==='..')
      &&!files.has(path)&&Buffer.isBuffer(bytes)&&bytes.length&&sha(bytes)===item.digest,'COMPONENT');
    files.set(path,bytes);
    byPath.set(path,item);
  }
  const read=path=>{
    need(files.has(path),'FILE');
    return JSON.parse(files.get(path).toString('utf8'));
  };
  const contractPath=centralContractPath(key),document=read(contractPath);
  const origin=path=>bundle.source_origins[revision+':'+path];
  need(document.contract_key===key&&document.brain_workflow_key===key&&document.source_repo===undefined
    &&equal(workflow.contract_source,origin(contractPath)),'CONTRACT');
  const profile=workflow.runtime.profile_ref;
  const {kind,...ref}=byPath.get(profile.path)??{};
  need(kind==='code'&&equal(ref,profile)&&profile.path===document.implementation?.foundation_registration?.profile
    &&equal(workflow.runtime,{...document.runtime,profile_ref:profile})
    &&equal(origin(profile.path),{kind:'derived',from:workflow.contract_source,digest:profile.digest}),'PROFILE');
  const lock=read('distribution/verification-source.json'),verifier=workflow.verification_source;
  need(commit(lock.revision)&&verifier.repo===repo&&verifier.revision===lock.revision&&equal(lock.files,verifier.files)
    &&verifier.entry===workflow.verification?.entry&&Object.keys(lock.files).length>0
    &&Object.hasOwn(lock.files,verifier.entry.split('#')[0]),'VERIFICATION');
  const entry=verifier.entry.split('#')[0];
  need(readVersion(files.get(entry))===verifier.version,'VERIFICATION');
  const capabilities=new Set(Object.values(workflow.shared_capabilities).flat());
  if(capabilities.size){
    const shared=read('shared-capabilities/catalog.json');
    for(const name of capabilities){
      const script=byPath.get('shared-capabilities/'+name+'/main.py');
      need(shared.schema===1&&/^[a-z][a-z0-9.-]*$/.test(name)&&script?.kind==='code'
        &&script.digest==='sha256:'+shared.capabilities[name]?.sha256,'SHARED');
    }
  }
  const catalog=read('distribution/catalog.json');
  const rows=catalog.profiles?.zenithjoy?.files;
  need(catalog.version===1&&Array.isArray(rows),'CATALOG');
  const origins=bundle.source_origins;
  need(Object.keys(origins).length===files.size,'ORIGINS');
  const skillFiles=[],verificationFiles=[];
  for(const [path,b] of byPath){
    if(path===profile.path)continue;
    let source=path,rev=revision;
    if(b.kind==='skill'){
      const matches=rows.filter(row=>row.path===path);
      need(matches.length===1&&matches[0].source==='business-skills/zenithjoy/'+path
        &&'sha256:'+matches[0].sha256===b.digest,'SKILL');
      source=matches[0].source;
      skillFiles.push(b);
    }else if(Object.hasOwn(lock.files,path)){
      need('sha256:'+lock.files[path]===b.digest,'VERIFICATION');
      rev=lock.revision;
      verificationFiles.push(b);
    }
    need(equal(origin(path),{repo,revision:rev,path:source,digest:b.digest}),'ORIGIN');
  }
  const sameSet=(actual,expected)=>Array.isArray(actual)&&actual.length===expected.length
    &&new Set(actual.map(x=>x.path)).size===actual.length&&actual.every(b=>expected.some(x=>equal(x,b)));
  need(verificationFiles.length===Object.keys(lock.files).length&&sameSet(workflow.verification_files,verificationFiles)
    &&sameSet(workflow.definition_bindings,[byPath.get(profile.path),...skillFiles])
    &&equal(workflow.definition_bindings,workflow.implementation_bindings),'BINDINGS');
  return {bundle,workflow,files,document};
}

async function catalogFor(revision,options){
  need(commit(revision),'REVISION');
  const check=()=>need(!options.signal?.aborted&&!(Date.now()>=options.deadline),'DEADLINE');
  check();
  const session=options.gitSession??options;
  const cached=sessions.get(session);
  if(cached?.revision===revision&&cached.reader===options.readArtifact)return cached.result;
  const result=(async()=>{
    const reader=options.readArtifact??(await import('./central-workflow-artifact.js')).readCentralArtifact;
    const archive=await reader(revision,options);
    check();
    const keys=[...archive.keys()].filter(p=>/^[a-z][a-z0-9_.-]{0,99}\/bundle\.json$/.test(p)).map(p=>p.split('/')[0]);
    const parsed=new Map();
    return {keys,load(key){
      need(keys.includes(key),'MISSING');
      if(!parsed.has(key))parsed.set(key,inspect(archive,key,revision));
      return parsed.get(key);
    }};
  })();
  sessions.set(session,{revision,reader:options.readArtifact,result});
  try{return await result;}catch(error){if(sessions.get(session)?.result===result)sessions.delete(session);throw error;}
}

export async function readCentralWorkflow(key,revision,options={}){
  return (await catalogFor(revision,options)).load(key);
}

export async function readCentralBinding(binding,options){
  const {kind,repo,revision,path,digest}=binding;
  need(repo===CENTRAL_REPO&&['skill','code'].includes(kind)&&/^sha256:[0-9a-f]{64}$/.test(digest),'BINDING');
  const catalog=await catalogFor(revision,options);
  let found;
  for(const key of catalog.keys){
    const {workflow,bundle,files}=catalog.load(key);
    const b=workflow.definition_bindings.find(item=>item.path===path);
    if(!b)continue;
    need(b.kind===kind&&b.digest===digest,'BINDING');
    const origin=bundle.source_origins[revision+':'+path];
    need(!found||equal(found.origin,origin),'AMBIGUOUS');
    found={origin,bytes:files.get(path)};
  }
  need(found,'BINDING');
  const resolved=kind==='skill'?{repo,revision,path:found.origin.path}:undefined;
  need(binding.resolved_source===undefined||equal(binding.resolved_source,resolved),'ORIGIN');
  return {bytes:Buffer.from(found.bytes),content:found.bytes.toString('utf8'),...(resolved?{resolved_source:resolved}:{})};
}

export async function centralReferencedActivities(revision,options={}){
  const catalog=await catalogFor(revision,options);
  return new Set(catalog.keys.flatMap(key=>catalog.load(key).document.activities
    .filter(slot=>Object.hasOwn(slot,'ref')).map(slot=>slot.ref)));
}
