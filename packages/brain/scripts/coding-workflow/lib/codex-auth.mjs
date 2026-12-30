import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

// 这里只冻结认证引用；密钥检查必须留在模型调用边界，不能阻断Code或动作读回。
export function normalizeCodexAuth(value,legacyHome){
  if(value===undefined)return undefined;
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['mode','home'].includes(k))
    ||!['api-only','subscription'].includes(value.mode)||typeof value.home!=='string'||!path.isAbsolute(value.home)
    ||value.home.includes('\0'))throw Error('codex_auth_config_invalid');
  const auth={mode:value.mode,home:path.resolve(value.home)};
  if(legacyHome!==undefined&&(typeof legacyHome!=='string'||path.resolve(legacyHome)!==auth.home))throw Error('codex_auth_home_conflict');
  return auth;
}
const reservedEnv=key=>/^(?:OPENAI_|CODEX_|CODING_WF_CODEX_|AZURE_OPENAI_|CHATGPT_)/i.test(key)
  ||/(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|OAUTH|BASE_URL|PROVIDER)/i.test(key);
export function codexAuthEnvironment(env,auth){
  if(!auth)return env;
  return {...Object.fromEntries(Object.entries(env).filter(([key])=>!reservedEnv(key))),CODEX_HOME:auth.home};
}
const configKeys=new Set(['approval_policy','model','model_reasoning_effort','model_reasoning_summary','model_verbosity','personality','service_tier']);
export function validateCodexAuthArgs(codex,auth){
  if(!auth)return;
  if(!Array.isArray(codex.args??[])||!Array.isArray(codex.env_keys??[])
    ||(codex.env_keys??[]).some(key=>typeof key!=='string'||reservedEnv(key)))throw Error('codex_auth_override_rejected');
  const args=codex.args??[];
  for(let i=0;i<args.length;i++){
    const arg=args[i];if(typeof arg!=='string')throw Error('codex_auth_override_rejected');
    let config;
    if(arg==='-c'||arg==='--config')config=args[++i];
    else if(arg.startsWith('--config='))config=arg.slice(9);
    else if(arg.startsWith('-c')&&arg.length>2)config=arg.slice(2);
    if(config!==undefined){
      if(typeof config!=='string'||!configKeys.has(config.split('=',1)[0].trim()))throw Error('codex_auth_override_rejected');
    }else if(['--model','-m','--ask-for-approval','-a','--enable','--disable'].includes(arg)){
      if(typeof args[++i]!=='string'||args[i].startsWith('-'))throw Error('codex_auth_override_rejected');
    }else throw Error('codex_auth_override_rejected');
  }
}
function readAuth(auth){
  let fd;
  try{
    const directory=fs.lstatSync(auth.home),file=path.join(auth.home,'auth.json');
    if(!directory.isDirectory()||directory.isSymbolicLink()||(directory.mode&0o777)!==0o700
      ||directory.uid!==process.getuid())throw Error();
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||(stat.mode&0o777)!==0o600||stat.uid!==process.getuid()||stat.size>65536)throw Error();
    const value=JSON.parse(fs.readFileSync(fd,'utf8'));
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error();
    if(auth.mode==='api-only'){
      if(value.auth_mode!=='apikey'||typeof value.OPENAI_API_KEY!=='string'||!value.OPENAI_API_KEY.trim()
        ||Object.keys(value).some(k=>!['auth_mode','OPENAI_API_KEY'].includes(k)))throw Error();
    }else if(value.auth_mode!=='chatgpt'||value.OPENAI_API_KEY!=null||!value.tokens
      ||typeof value.tokens.access_token!=='string'||!value.tokens.access_token.trim())throw Error();
  }catch{throw Error('codex_auth_unavailable');}
  finally{if(fd!==undefined)fs.closeSync(fd);}
}
export function prepareCodexAuth(value,{legacyHome,codex}={}){
  const auth=normalizeCodexAuth(value,legacyHome);if(!auth)return null;
  if(codex)validateCodexAuthArgs(codex,auth);
  readAuth(auth);
  const args=['-c',`forced_login_method=${JSON.stringify(auth.mode==='api-only'?'api':'chatgpt')}`,
    '-c','cli_auth_credentials_store="file"','-c','model_provider="openai"'];
  if(codex){
    const toml=value=>value&&typeof value==='object'&&!Array.isArray(value)
      ?`{${Object.entries(value).map(([key,v])=>`${JSON.stringify(key)}=${toml(v)}`).join(',')}}`:JSON.stringify(value);
    const permissions={commander_activity:{extends:':workspace',filesystem:{[auth.home]:'deny',[path.join(process.env.HOME||os.homedir(),'.credentials')]:'deny'},network:{enabled:true}}};
    args.push('-c','default_permissions="commander_activity"','-c',`permissions=${toml(permissions)}`);
  }
  return {auth,identity:createHash('sha256').update(JSON.stringify(auth)).digest('hex'),
    args};
}

function watchHome(bin) {
  if(path.basename(bin)!=='watch-pr')return process.env.HOME;
  const adapter=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../../..');
  if(path.basename(adapter)!=='.poteto-adapter')return process.env.HOME;
  const home=path.join(adapter,'.pstack-home'),git=path.join(home,'.local/share/pstack-upstream-20261108/.git');
  if(process.env.PSTACK_HOME!==home||fs.realpathSync(git)!==git||!fs.statSync(git).isDirectory())throw Error('watch_source_invalid');
  return home;
}
async function boundedReadProcess(bin,args,{timeout,signal,cwd}={}) {
  const {spawn}=await import('node:child_process');
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(Error('read_cancelled'));
    const child=spawn(bin,args,{cwd,detached:true,stdio:['ignore','pipe','ignore'],
      env:{PATH:process.env.PATH,HOME:watchHome(bin),PSTACK_HOME:process.env.PSTACK_HOME??'',GH_TOKEN:process.env.GH_TOKEN??'',GH_PROMPT_DISABLED:'1',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1'}});
    let forceTimer;const stop=()=>{try{process.kill(-child.pid,'SIGTERM');}catch{try{child.kill();}catch{}}
      if(!forceTimer)forceTimer=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}},1000);};
    const timer=setTimeout(stop,timeout);signal?.addEventListener('abort',stop,{once:true});let text='';
    child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{text+=chunk;if(text.length>1048576)stop();});
    child.on('error',reject);child.on('close',(code,killed)=>{clearTimeout(timer);if(forceTimer)clearTimeout(forceTimer);signal?.removeEventListener('abort',stop);if(text.length>1048576)return reject(Error('read_too_large'));resolve({code,signal:killed,text});});
  });
}

const canonicalObservation=value=>Array.isArray(value)?value.map(canonicalObservation):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonicalObservation(value[key])])):value;
function initialWatchInput(task,taskId,runId,owner,branch) {
  const p=task.payload,a=task.managed_delivery?.execution_authority,s=p?.director_coding_scope;
  if(!taskId||task.id!==taskId||task.status!=='in_progress'||task.task_type!=='codex_dev'||task.executor_kind!=='external-worker'
    ||!owner||task.claimed_by!==owner||!runId||p?.current_run_id!==runId||!branch||p.branch!==branch
    ||!task.project_id||p.director_request!==true||p.repo!=='cecelia'||p.base_repo!=='perfectuser21/cecelia'
    ||s?.status!=='frozen'||s.map_node!=='F1'||s.domain_version!==1||s.resolver!=='director-cecelia-f1-v1'||!/^[a-f0-9]{64}$/.test(s.digest)
    ||a?.state!=='observed_running'||a.run_id!==runId||a.claimer!==owner||typeof a.claim_epoch!=='string'||!a.claim_epoch.trim()
    ||p.stop_requested||p.cancel_requested||p.owner_hold||task.result?.ship_terminal!=null||task.result?.handoff!=null
    ||['expired','released','conflict'].includes(task.managed_delivery.lease_status))return null;
  return {mode:'initial',repo:p.base_repo,branch,claim_epoch:a.claim_epoch,project_id:task.project_id,scope_digest:s.digest};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if(process.argv[2]==='--initial-watch-input') {
    const [id,run,owner,branch,fixed]=process.argv.slice(3),task=JSON.parse(fs.readFileSync(0,'utf8'));
    const input=initialWatchInput(task,id,run,owner,branch);
    if(input&&JSON.stringify(canonicalObservation(task.payload.director_coding_scope))===JSON.stringify(canonicalObservation(JSON.parse(fixed))))
      process.stdout.write(JSON.stringify(input));
  }
}
export async function observeManagedPr({directory,root,api,taskId,runId,owner,trusted,signal,once=false}) {
  const initial=trusted.mode==='initial';
  const directoryReal=fs.realpathSync(directory),rootReal=fs.realpathSync(root),stat=fs.lstatSync(directory);
  if(directoryReal!==directory||!directoryReal.startsWith(rootReal+path.sep)||!stat.isDirectory()||stat.isSymbolicLink()
    ||stat.uid!==process.getuid()||(stat.mode&0o077)||!/^https?:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/.test(api)
    ||!/^[-a-zA-Z0-9_.]+\/[-a-zA-Z0-9_.]+$/.test(trusted.repo??'')||(initial?trusted.repo!=='perfectuser21/cecelia':!Number.isSafeInteger(trusted.pr_number)))throw Error('observer_invalid');
  const target=path.join(directory,'status.json');
  const publish=value=>{const temporary=path.join(directory,`.status-${process.pid}`);let fd;
    try{fd=fs.openSync(temporary,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
      fs.writeFileSync(fd,JSON.stringify(value)+'\n');fs.closeSync(fd);fd=undefined;fs.renameSync(temporary,target);
    }finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(temporary);}catch{}}};
  const gh=async(args,allowed=[0],bin='gh')=>{const r=await boundedReadProcess(bin,args,{timeout:30000,signal});
    if(!allowed.includes(r.code)||r.signal)throw Error('observer_unavailable');return JSON.parse(r.text);};
  const read=async url=>{const r=await fetch(url,{redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000)});if(r.status!==200)throw Error('observer_unavailable');return r.json();};
  const taskUrl=`${api}/api/brain/tasks/${taskId}`,guardUrl=`${taskUrl}/${initial?'managed-pr-watch':'managed-pr-candidate-capability'}?run_id=${runId}`;
  const identity=(task,guard)=>{const c=task.result?.ship_candidate,p=initial?guard:guard.candidate;
    if(initial){
      const binding=initialWatchInput(task,taskId,runId,owner,trusted.branch);
      if(!binding||Object.entries(binding).some(([k,v])=>trusted[k]!==v)
        ||c?.schema_version!==1||c.stage!=='candidate'||c.branch!==trusted.branch||c.evidence?.length!==1||c.evidence[0].result!=='OBSERVED'
        ||!Number.isSafeInteger(c.pr_number)||c.pr_number<1||c.pr_url!==`https://github.com/${trusted.repo}/pull/${c.pr_number}`)throw Error();
    } else if(guard.schema_version!=='managed-candidate-patch/v1'||c?.pr_number!==trusted.pr_number||c?.pr_url!==trusted.pr_url)throw Error();
    const hash=createHash('sha256').update(JSON.stringify(canonicalObservation(c))).digest('hex');
    if(task.id!==taskId||task.status!=='in_progress'||task.claimed_by!==owner||typeof task.claimed_at!=='string'||!task.claimed_at.trim()||task.payload?.current_run_id!==runId
      ||task.payload?.stop_requested||task.payload?.cancel_requested||task.payload?.owner_hold
      ||task.managed_delivery?.execution_authority?.state==='blocked'||['expired','released','conflict'].includes(task.managed_delivery?.lease_status)
      ||(task.lease_until!=null&&!(Date.parse(task.lease_until)>Date.now()))
      ||guard.task_id!==taskId||guard.run_id!==runId||guard.claimed_by!==owner||guard.claim_epoch!==trusted.claim_epoch
      ||!c||c.task_id!==taskId||c.current_run_id!==runId||c.actor!==owner||c.repo!==trusted.repo
      ||c.pr_state!=='OPEN'||c.merged!==false||!/^[a-f0-9]{40}$/.test(c.head_sha??'')||!p||p.repo!==c.repo||p.branch!==trusted.branch||p.pr_number!==c.pr_number||p.pr_url!==c.pr_url
      ||p.head_sha!==c.head_sha||p.candidate_sha256!==hash||!/^[a-f0-9]{40}$/.test(p.main_sha??'')||!/^[a-f0-9]{40}$/.test(p.pr_base_sha??''))throw Error('observer_unavailable');
    return p;};
  do {
    try {
      const beforeTask=await read(taskUrl);
      if(initial&&!beforeTask.result?.ship_candidate)throw Error();
      const before=await read(guardUrl),pr=identity(beforeTask,before);
      const view=await gh(['pr','view',String(pr.pr_number),'--repo',pr.repo,'--json','number,url,state,headRefName,headRefOid,isCrossRepository,baseRefOid,baseRefName']);
      if((initial&&view.baseRefName!=='main')||view.number!==pr.pr_number||view.url!==pr.pr_url||view.state!=='OPEN'||view.headRefName!==pr.branch
        ||view.headRefOid!==pr.head_sha||view.isCrossRepository!==false||view.baseRefOid!==pr.pr_base_sha)throw Error();
      const watcher=path.join(rootReal,'.managed-skills/.claude/skills/dev/scripts/watch-pr');
      if(fs.realpathSync(watcher)!==watcher||!fs.statSync(watcher).isFile())throw Error();
      const [org,repository]=pr.repo.split('/'),watched=await gh(['--owner',org,'--repo',repository,'--pr',String(pr.pr_number),'--status-only'],[0],watcher),row=watched?.rows?.[0];
      if(watched?.kind!=='STATUS'||watched.rows.length!==1||row?.kind!=='open'||row.context?.owner!==org||row.context?.repo!==repository||row.context?.number!==pr.pr_number
        ||(initial&&(row.facts?.headRefName!==pr.branch||row.facts?.baseRefName!=='main'))
        ||row.facts?.headRefOid!==pr.head_sha||!['ci-clean','ci-pending','ci-failing','ci-github-rejected'].includes(row.ci?.kind)
        ||!Array.isArray(row.threads)||!['MERGEABLE','CONFLICTING','UNKNOWN'].includes(row.facts?.mergeable)||typeof row.facts?.isDraft!=='boolean')throw Error();
      const checks=await gh(['pr','checks',String(pr.pr_number),'--repo',pr.repo,'--json','bucket'],[0,1,8]);
      if(!Array.isArray(checks)||checks.length>1000)throw Error();const buckets={pass:0,fail:0,pending:0,skipping:0,cancel:0};
      for(const check of checks){if(!Object.hasOwn(buckets,check?.bucket))throw Error();buckets[check.bucket]++;}
      const after=await read(guardUrl),afterTask=await read(taskUrl);identity(afterTask,after);
      if(JSON.stringify(canonicalObservation(before))!==JSON.stringify(canonicalObservation(after)))throw Error();
      const now=Date.now();publish({schema_version:'managed-pr-observation/v1',status:'observed',task_id:taskId,run_id:runId,
        repo:pr.repo,branch:pr.branch,pr_number:pr.pr_number,head_sha:pr.head_sha,main_sha:pr.main_sha,
        checked_at:new Date(now).toISOString(),expires_at:new Date(now+20000).toISOString(),checks:buckets,watcher:{ci:row.ci.kind,unresolved_threads:row.threads.length,mergeable:row.facts.mergeable,draft:row.facts.isDraft}});
    } catch {publish({schema_version:'managed-pr-observation/v1',status:'unavailable'});}
    if(once||signal?.aborted)break;
    await new Promise(resolve=>{const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);resolve();},timer=setTimeout(done,5000);signal?.addEventListener('abort',done,{once:true});});
  } while(!signal?.aborted);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--observe-managed-pr') {
  const [directory,root,api,taskId,runId,owner,raw]=process.argv.slice(3),controller=new AbortController(),parent=process.ppid;
  process.on('SIGTERM',()=>controller.abort());const monitor=setInterval(()=>{if(process.ppid!==parent)controller.abort();},1000);
  try{await observeManagedPr({directory,root,api,taskId,runId,owner,trusted:JSON.parse(raw),signal:controller.signal});}catch{process.exitCode=1;}finally{clearInterval(monitor);}
}

export async function shipManagedPr({output,root,api,taskId,runId,owner,trusted,waitBudgetMs=600000,taskPollMs=5000,remotePollMs=30000}) {
  const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,sha=/^[a-f0-9]{40}$/;
  const fail=()=>{throw Error('managed_shipping_unconfirmed');};
  let fd,request;
  try{fd=fs.openSync(output,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const s=fs.fstatSync(fd);
    if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||s.size>1024)fail();const raw=fs.readFileSync(fd,'utf8');request=JSON.parse(raw);
    let compact='',quoted=false,escaped=false;for(const ch of raw){if(quoted){compact+=ch;if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')quoted=false;}else if(ch==='"'){quoted=true;compact+=ch;}else if(!/\s/.test(ch))compact+=ch;}
    if(compact!==JSON.stringify(request))fail();
  }finally{if(fd!==undefined)fs.closeSync(fd);}
  if(!request||Array.isArray(request)||Object.keys(request).sort().join(',')!=='action,base,head,pr,repo,run_id,task_id'
    ||request.action!=='request_merge'||request.task_id!==taskId||request.run_id!==runId||!uuid.test(taskId)||!uuid.test(runId)
    ||request.repo!=='perfectuser21/cecelia'||request.repo!==trusted.repo||request.pr!==trusted.pr_number
    ||!Number.isSafeInteger(request.pr)||!sha.test(request.head??'')||!sha.test(request.base??'')
    ||!/^https?:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/.test(api))fail();
  const deadline=Date.now()+waitBudgetMs,controller=new AbortController(),remaining=()=>{const n=deadline-Date.now();if(n<=0)fail();return n;};
  const read=async suffix=>{const r=await fetch(`${api}/api/brain/tasks/${taskId}/${suffix}?run_id=${runId}`,{redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(Math.min(120000,remaining()))])});if(r.status!==200)fail();return r.json();};
  const ready=async()=>{const r=await read('managed-pr-shipping-readiness'),now=Date.now(),checked=Date.parse(r.checked_at),expires=Date.parse(r.expires_at);
    if(r.schema_version!=='managed-pr-shipping-readiness/v1'||r.task_id!==taskId||r.run_id!==runId||r.claimed_by!==owner||r.claim_epoch!==trusted.claim_epoch
      ||r.repo!==request.repo||r.branch!==trusted.branch||r.pr_number!==request.pr||r.pr_url!==trusted.pr_url||r.head_sha!==request.head||r.main_sha!==request.base||!sha.test(r.pr_base_sha??'')
      ||!Number.isFinite(checked)||!Number.isFinite(expires)||checked>now||expires<=now||expires-checked>15000
      ||!Array.isArray(r.required_checks)||!r.required_checks.length||r.required_checks.some(x=>typeof x!=='string'||!x)||new Set(r.required_checks).size!==r.required_checks.length)fail();return r;};
  const capability=async()=>{const c=await read('managed-pr-candidate-capability'),p=c.candidate;
    if(c.schema_version!=='managed-candidate-patch/v1'||c.task_id!==taskId||c.run_id!==runId||c.claimed_by!==owner||c.claim_epoch!==trusted.claim_epoch
      ||!p||p.repo!==request.repo||p.branch!==trusted.branch||p.pr_number!==request.pr||p.pr_url!==trusted.pr_url||p.head_sha!==request.head||p.main_sha!==request.base
      ||!/^[a-f0-9]{64}$/.test(p.candidate_sha256??''))fail();return c;};
  const command=(bin,args,timeout=30000)=>boundedReadProcess(bin,args,{timeout:Math.min(timeout,remaining()),signal:controller.signal});
  const gh=async(args,allowed=[0])=>{const r=await command('gh',args);if(!allowed.includes(r.code)||r.signal)fail();return JSON.parse(r.text);};
  const view=()=>gh(['pr','view',String(request.pr),'--repo',request.repo,'--json','number,url,state,headRefName,headRefOid,isCrossRepository,baseRefName,baseRefOid,mergedAt,mergeCommit']);
  const matching=v=>v.number===request.pr&&v.url===trusted.pr_url&&v.headRefName===trusted.branch&&v.headRefOid===request.head
    &&v.isCrossRepository===false&&v.baseRefName==='main';
  const watcher=path.join(root,'.managed-skills/.claude/skills/dev/scripts/watch-pr');
  if(fs.realpathSync(watcher)!==watcher||!fs.statSync(watcher).isFile())fail();
  const [org,repo]=request.repo.split('/'),turn=path.dirname(output),runDirectory=path.dirname(turn);
  const taskDirectory=path.dirname(runDirectory),taskStat=fs.lstatSync(taskDirectory),runStat=fs.lstatSync(runDirectory),turnStat=fs.lstatSync(turn);
  if(fs.realpathSync(turn)!==turn||fs.realpathSync(runDirectory)!==runDirectory||path.basename(runDirectory)!==runId||path.basename(path.dirname(runDirectory))!==taskId
    ||fs.realpathSync(taskDirectory)!==taskDirectory||!taskStat.isDirectory()||taskStat.uid!==process.getuid()||(taskStat.mode&0o077)
    ||!path.basename(turn).startsWith('.shipping-turn.')||!runStat.isDirectory()||!turnStat.isDirectory()||runStat.uid!==process.getuid()||turnStat.uid!==process.getuid()||(runStat.mode&0o077)||(turnStat.mode&0o077))fail();
  const confirm=async(result)=>{if(!matching(result)||result.state!=='MERGED'||!result.mergedAt||!sha.test(result.mergeCommit?.oid??''))return null;
    const watched=await command(watcher,['--owner',org,'--repo',repo,'--pr',String(request.pr),'--status-only'],45000);let state;
    try{state=JSON.parse(watched.text.trim().split('\n').at(-1));}catch{return null;}
    const row=state?.rows?.[0];if(watched.code!==0||watched.signal||state?.kind!=='STATUS'||state.rows.length!==1||row?.kind!=='merged'
      ||row.context?.owner!==org||row.context?.repo!==repo||row.context?.number!==request.pr||row.facts?.headRefOid!==request.head||row.facts?.baseRefName!=='main')return null;
    const receipt={status:'merged',task_id:taskId,run_id:runId,repo:request.repo,pr:request.pr,head:request.head,base:request.base,merge_sha:result.mergeCommit.oid};
    return receipt;};
  const prior=await view();if(!matching(prior))fail();if(prior.state==='MERGED'){const landed=await confirm(prior);return landed?{...landed,status:'already_merged'}:{status:'unconfirmed'};}
  if(prior.state!=='OPEN')return {status:'unconfirmed'};
  const firstCapability=await capability(),pinned=firstCapability.candidate;
  const intent={schema_version:'managed-pr-merge-intent/v1',task_id:taskId,run_id:runId,claimed_by:owner,claim_epoch:trusted.claim_epoch,
    repo:request.repo,branch:trusted.branch,pr_number:request.pr,pr_url:trusted.pr_url,head_sha:request.head,main_sha:request.base,candidate_sha256:pinned.candidate_sha256};
  const intentPath=path.join(runDirectory,`.managed-pr-intent-${createHash('sha256').update(JSON.stringify(canonicalObservation(intent))).digest('hex')}.json`),intentData=JSON.stringify(intent)+'\n';let intentFd;
  try{intentFd=fs.openSync(intentPath,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);fs.writeFileSync(intentFd,intentData);fs.fsyncSync(intentFd);}
  catch(error){if(error.code!=='EEXIST')fail();let existing;try{existing=fs.openSync(intentPath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(existing);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||st.size>4096||fs.readFileSync(existing,'utf8')!==intentData)fail();}finally{if(existing!==undefined)fs.closeSync(existing);}}
  finally{if(intentFd!==undefined)fs.closeSync(intentFd);}
  console.log(JSON.stringify({status:'operator_intent_pending',task_id:taskId,run_id:runId,pr:request.pr,head:request.head,main:request.base,intent_sha256:createHash('sha256').update(intentData).digest('hex')}));
  let claimedAt,monitor,monitorBusy=false;
  const checkTask=async()=>{const response=await fetch(`${api}/api/brain/tasks/${taskId}`,{redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(Math.min(10000,remaining()))])});if(response.status!==200)fail();const task=await response.json();
    if(task.id!==taskId||task.status!=='in_progress'||task.claimed_by!==owner||typeof task.claimed_at!=='string'||!task.claimed_at.trim()||task.payload?.current_run_id!==runId
      ||task.payload?.stop_requested||task.payload?.cancel_requested||task.payload?.owner_hold
      ||task.managed_delivery?.execution_authority?.state==='blocked'||['expired','released','conflict'].includes(task.managed_delivery?.lease_status)
      ||(task.lease_until!=null&&!(Date.parse(task.lease_until)>Date.now()))||(claimedAt!==undefined&&task.claimed_at!==claimedAt)
      ||createHash('sha256').update(JSON.stringify(canonicalObservation(task.result?.ship_candidate))).digest('hex')!==pinned.candidate_sha256)fail();claimedAt=task.claimed_at;};
  try {
  await checkTask();monitor=setInterval(()=>{if(monitorBusy)return;monitorBusy=true;checkTask().catch(()=>{console.error('managed_shipping_binding_lost');controller.abort();}).finally(()=>{monitorBusy=false;});},taskPollMs);monitor.unref();
  try {
  const first=await ready();if(pinned.pr_base_sha!==first.pr_base_sha)fail();
  const observed=await command(watcher,['--owner',org,'--repo',repo,'--pr',String(request.pr),'--timeout','30','--interval','5'],45000);
  if(observed.code!==0||observed.signal)fail();let verdict;try{verdict=JSON.parse(observed.text.trim().split('\n').at(-1));}catch{fail();}
  const proof=verdict?.scope?.pr,context=proof?.context;
  if(verdict?.kind!=='READY'||verdict?.scope?.kind!=='single'||proof?.kind!=='ready-pr'||context?.owner!==org||context?.repo!==repo||context?.number!==request.pr
    ||proof?.proof?.mergeability!=='clear'||!Array.isArray(proof.proof.threads)||proof.proof.threads.length||proof.proof.ci?.kind!=='ci-clean'||proof.proof.gate?.state!=='OPEN'||proof.proof.gate?.draft!=='not-draft')fail();
  const protection=await gh(['api',`repos/${request.repo}/branches/main/protection/required_status_checks`]);
  if(protection?.strict!==true||!Array.isArray(protection.contexts)||!protection.contexts.length||JSON.stringify([...protection.contexts].sort())!==JSON.stringify([...first.required_checks].sort()))fail();
  const checks=await gh(['pr','checks',String(request.pr),'--repo',request.repo,'--required','--json','name,workflow,bucket']);
  if(!Array.isArray(checks)||!checks.length||checks.some(x=>x?.bucket!=='pass')||!first.required_checks.every(name=>checks.some(x=>x.name===name||`${x.workflow} / ${x.name}`===name)))fail();
  const before=await view();if(!matching(before)||before.state!=='OPEN'||before.baseRefOid!==first.pr_base_sha)fail();
  const last=await ready(),lastCapability=await capability();
  if(JSON.stringify(canonicalObservation({...first,checked_at:null,expires_at:null}))!==JSON.stringify(canonicalObservation({...last,checked_at:null,expires_at:null}))
    ||JSON.stringify(canonicalObservation(firstCapability))!==JSON.stringify(canonicalObservation(lastCapability))||Date.now()>=Date.parse(last.expires_at))fail();
  } catch { console.error('managed_shipping_readiness_unconfirmed'); }
  let nextRemote=0;
  while(Date.now()<deadline&&!controller.signal.aborted){
    try{await checkTask();}catch{console.error('managed_shipping_binding_lost');return {status:'unconfirmed'};}
    if(Date.now()>=nextRemote){try{let currentCapability;
      try{currentCapability=await capability();}catch{console.error('managed_shipping_authority_unconfirmed');return {status:'unconfirmed'};}
      if(JSON.stringify(canonicalObservation(currentCapability))!==JSON.stringify(canonicalObservation(firstCapability))){console.error('managed_shipping_authority_changed');return {status:'unconfirmed'};}
      const current=await view();if(!matching(current))return {status:'unconfirmed'};
      if(current.state==='MERGED'){const landed=await confirm(current);return landed?{...landed,status:'observed_merged'}:{status:'unconfirmed'};}
      if(current.state!=='OPEN'||current.baseRefOid!==currentCapability.candidate.pr_base_sha)return {status:'unconfirmed'};
      nextRemote=Date.now()+remotePollMs;
    }catch{return {status:'unconfirmed'};}}
    await new Promise(resolve=>{const done=()=>{clearTimeout(timer);controller.signal.removeEventListener('abort',done);resolve();},timer=setTimeout(done,Math.min(taskPollMs,Math.max(0,deadline-Date.now())));controller.signal.addEventListener('abort',done,{once:true});});
  }
  if(Date.now()>=deadline)console.error('managed_shipping_wait_expired');
  return {status:'unconfirmed'};
  } finally {if(monitor)clearInterval(monitor);controller.abort();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--ship-managed-pr') {
  const [output,root,api,taskId,runId,owner,raw]=process.argv.slice(3);
  try{const result=await shipManagedPr({output,root,api,taskId,runId,owner,trusted:JSON.parse(raw)});console.log(JSON.stringify(result));if(result.status!=='merged')process.exitCode=1;}
  catch{console.error('managed_shipping_unconfirmed');process.exitCode=1;}
}

export async function attachManagedReview({output,api,taskId,runId,owner,trusted,waitBudgetMs=600000,pollMs=5000}) {
  const sha=/^[a-f0-9]{64}$/,oid=/^[a-f0-9]{40}$/,uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const fail=()=>{throw Error('managed_review_unconfirmed');};let fd,request;
  try{fd=fs.openSync(output,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||st.size>1024)fail();const raw=fs.readFileSync(fd,'utf8');request=JSON.parse(raw);let compact='',quoted=false,escaped=false;for(const ch of raw){if(quoted){compact+=ch;if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')quoted=false;}else if(ch==='"'){quoted=true;compact+=ch;}else if(!/\s/.test(ch))compact+=ch;}if(compact!==JSON.stringify(request))fail();}
  finally{if(fd!==undefined)fs.closeSync(fd);}
  if(!request||Array.isArray(request)||Object.keys(request).sort().join(',')!=='action,base,head,pr,repo,run_id,task_id'
    ||request.action!=='request_attach_review'||request.task_id!==taskId||request.run_id!==runId||!uuid.test(taskId)||!uuid.test(runId)
    ||request.repo!=='perfectuser21/cecelia'||request.repo!==trusted.repo||request.pr!==trusted.pr_number||!Number.isSafeInteger(request.pr)||!oid.test(request.head??'')||!oid.test(request.base??'')||!/^https?:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/.test(api))fail();
  const turn=path.dirname(output),runDirectory=path.dirname(turn),taskDirectory=path.dirname(runDirectory),runStat=fs.lstatSync(runDirectory),taskStat=fs.lstatSync(taskDirectory);
  if(fs.realpathSync(turn)!==turn||fs.realpathSync(runDirectory)!==runDirectory||fs.realpathSync(taskDirectory)!==taskDirectory||path.basename(runDirectory)!==runId
    ||path.basename(taskDirectory)!==taskId||!path.basename(turn).startsWith('.shipping-turn.')||!runStat.isDirectory()||!taskStat.isDirectory()
    ||runStat.uid!==process.getuid()||taskStat.uid!==process.getuid()||(runStat.mode&0o077)||(taskStat.mode&0o077))fail();
  const deadline=Date.now()+waitBudgetMs,controller=new AbortController(),remaining=()=>{const n=deadline-Date.now();if(n<=0)fail();return n;};
  const read=async suffix=>{const r=await fetch(`${api}/api/brain/tasks/${taskId}${suffix}`,{redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(Math.min(suffix?120000:10000,remaining()))])});if(r.status===204)return null;if(r.status!==200)fail();const body=await r.json();if(!body||typeof body!=='object'||Array.isArray(body))fail();return body;};
  const capUrl=`/managed-pr-candidate-capability?run_id=${runId}`,permitUrl=`/managed-pr-review-permit?run_id=${runId}`,completionUrl=`/managed-pr-review-completion?run_id=${runId}`;
  const cap=await read(capUrl),old=cap?.candidate;
  if(cap?.schema_version!=='managed-candidate-patch/v1'||cap.task_id!==taskId||cap.run_id!==runId||cap.claimed_by!==owner||cap.claim_epoch!==trusted.claim_epoch
    ||!old||old.repo!==request.repo||old.branch!==trusted.branch||old.pr_number!==request.pr||old.pr_url!==trusted.pr_url||old.head_sha!==request.head||old.main_sha!==request.base||!sha.test(old.candidate_sha256??''))fail();
  let claimedAt,selection,monitor,busy=false,recording=false;
  const taskRead=async()=>{const task=await read('');if(task?.id!==taskId||task.status!=='in_progress'||task.claimed_by!==owner||typeof task.claimed_at!=='string'||!task.claimed_at.trim()
    ||(claimedAt!==undefined&&task.claimed_at!==claimedAt)||task.payload?.current_run_id!==runId||task.payload?.stop_requested||task.payload?.cancel_requested||task.payload?.owner_hold
    ||task.managed_delivery?.execution_authority?.state==='blocked'||['expired','released','conflict'].includes(task.managed_delivery?.lease_status)
    ||(task.lease_until!=null&&!(Date.parse(task.lease_until)>Date.now())))fail();
    const {model,reasoning_effort:effort}=task.payload;
    if(model!=='gpt-6.1-terra'||!['medium','high','xhigh'].includes(effort)
      ||(selection&&(selection.model!==model||selection.effort!==effort)))fail();
    selection??={model,effort};
    claimedAt=task.claimed_at;return task;};
  const hash=x=>createHash('sha256').update(JSON.stringify(canonicalObservation(x))).digest('hex');
  try {
    const initial=await taskRead(),candidate=initial.result?.ship_candidate;
    if(!candidate||candidate.task_id!==taskId||candidate.current_run_id!==runId||candidate.actor!==owner||candidate.repo!==request.repo||candidate.pr_number!==request.pr||candidate.pr_url!==trusted.pr_url||candidate.head_sha!==request.head||candidate.pr_state!=='OPEN'||candidate.merged!==false||hash(candidate)!==old.candidate_sha256)fail();
    console.error(`managed_review_request_pending task=${taskId} run=${runId} pr=${request.pr} head=${request.head} main=${request.base} candidate_sha256=${old.candidate_sha256}`);
    monitor=setInterval(()=>{if(busy)return;busy=true;taskRead().then(t=>{if(!recording&&hash(t.result?.ship_candidate)!==old.candidate_sha256)controller.abort();}).catch(()=>controller.abort()).finally(()=>{busy=false;});},pollMs);monitor.unref();
    const completed=await read(completionUrl);
    if(completed!==null){const keys='branch,candidate_sha256,claim_epoch,claimed_by,head_sha,main_sha,permit_id,pr_number,pr_url,repo,report_sha256,run_id,schema_version,task_id';
      if(Object.keys(completed).sort().join(',')!==keys||completed.schema_version!=='managed-pr-review-completed/v1'||completed.task_id!==taskId||completed.run_id!==runId
        ||completed.claimed_by!==owner||completed.claim_epoch!==trusted.claim_epoch||completed.repo!==request.repo||completed.branch!==trusted.branch||completed.pr_number!==request.pr
        ||completed.pr_url!==trusted.pr_url||completed.head_sha!==request.head||completed.main_sha!==request.base||completed.candidate_sha256!==old.candidate_sha256
        ||!uuid.test(completed.permit_id??'')||!sha.test(completed.report_sha256??'')||!Array.isArray(initial.result?.coding_pathway_selection?.acceptance)
        ||!initial.result.coding_pathway_selection.acceptance.length||!initial.result.coding_pathway_selection.acceptance.every(x=>candidate.dod_evidence?.[x]===completed.report_sha256)
        ||!Array.isArray(candidate.evidence)||candidate.evidence.filter(x=>x?.sha256===completed.report_sha256&&x.head_sha===request.head&&x.base_sha===request.base&&x.verifier&&x.verifier!==owner&&['PASS','PASS+NOTES'].includes(x.result)).length!==1)fail();
      const after=await read(capUrl),again=await read(completionUrl),currentTask=await taskRead();
      if(controller.signal.aborted||JSON.stringify(canonicalObservation(after))!==JSON.stringify(canonicalObservation(cap))||JSON.stringify(canonicalObservation(again))!==JSON.stringify(canonicalObservation(completed))||hash(currentTask.result?.ship_candidate)!==old.candidate_sha256)fail();
      const marker=path.join(runDirectory,`.managed-pr-review-reused-${old.candidate_sha256}`);let markerFd;
      try{markerFd=fs.openSync(marker,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);fs.writeFileSync(markerFd,completed.report_sha256+'\n');fs.fsyncSync(markerFd);}finally{if(markerFd!==undefined)fs.closeSync(markerFd);}
      let dirFd;try{dirFd=fs.openSync(runDirectory,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(dirFd);if(!st.isDirectory()||st.ino!==runStat.ino||st.dev!==runStat.dev||st.uid!==process.getuid()||(st.mode&0o077))fail();fs.fsyncSync(dirFd);}finally{if(dirFd!==undefined)fs.closeSync(dirFd);}
      if(controller.signal.aborted||hash((await taskRead()).result?.ship_candidate)!==old.candidate_sha256||JSON.stringify(canonicalObservation(await read(capUrl)))!==JSON.stringify(canonicalObservation(cap)))fail();
      console.error(`managed_review_already_recorded run=${runId} candidate_sha256=${old.candidate_sha256} report_sha256=${completed.report_sha256}`);
      return {status:'review_attached',candidate_sha256:old.candidate_sha256};
    }
    let permit;
    while(Date.now()<deadline&&!controller.signal.aborted){permit=await read(permitUrl);if(permit)break;
      await new Promise(resolve=>{const done=()=>{clearTimeout(timer);controller.signal.removeEventListener('abort',done);resolve();},timer=setTimeout(done,Math.min(Math.max(30000,pollMs),Math.max(0,deadline-Date.now())));controller.signal.addEventListener('abort',done,{once:true});});}
    const keys='agent_path,branch,claim_epoch,claimed_by,criteria,depth,effort,expires_at,head_sha,main_sha,model,old_candidate_sha256,parent_thread_id,permit_id,pr_number,pr_url,repo,report_sha256,run_id,schema_version,task_id,thread_id,turn_context_sha256,verdict,verifier';
    if(!permit||Object.keys(permit).sort().join(',')!==keys||permit.schema_version!=='managed-pr-review-permit/v1'||!uuid.test(permit.permit_id??'')
      ||permit.task_id!==taskId||permit.run_id!==runId||permit.claimed_by!==owner||permit.claim_epoch!==trusted.claim_epoch||permit.repo!==request.repo||permit.branch!==trusted.branch
      ||permit.pr_number!==request.pr||permit.pr_url!==trusted.pr_url||permit.head_sha!==request.head||permit.main_sha!==request.base||permit.old_candidate_sha256!==old.candidate_sha256
      ||!sha.test(permit.report_sha256??'')||!sha.test(permit.turn_context_sha256??'')||!uuid.test(permit.thread_id??'')||!uuid.test(permit.parent_thread_id??'')||permit.thread_id===permit.parent_thread_id
      ||!Number.isSafeInteger(permit.depth)||permit.depth<1||permit.depth>32||typeof permit.agent_path!=='string'||!permit.agent_path.startsWith('/root/')||permit.agent_path.length>206||/[\x00-\x1f\x7f]/.test(permit.agent_path)||permit.agent_path.includes('..')
      ||typeof permit.expires_at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(permit.expires_at)||!Number.isFinite(Date.parse(permit.expires_at))||Date.parse(permit.expires_at)<=Date.now()||permit.model!==selection.model||permit.effort!==selection.effort||typeof permit.verifier!=='string'||!permit.verifier.trim()||permit.verifier===owner||!['PASS','PASS+NOTES'].includes(permit.verdict)
      ||!Array.isArray(permit.criteria)||!permit.criteria.length||new Set(permit.criteria).size!==permit.criteria.length||!permit.criteria.every(x=>initial.result?.coding_pathway_selection?.acceptance?.includes(x)))fail();
    const current=await read(capUrl);if(JSON.stringify(canonicalObservation(current))!==JSON.stringify(canonicalObservation(cap))||hash((await taskRead()).result?.ship_candidate)!==old.candidate_sha256)fail();
    if(old.pr_base_sha!==request.base)fail();
    const report=path.join(runDirectory,`.managed-pr-review-${permit.report_sha256}.txt`);let reportFd,bytes;
    try{reportFd=fs.openSync(report,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(reportFd);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o777)!==0o400||st.size>1048576)fail();bytes=fs.readFileSync(reportFd);if(createHash('sha256').update(bytes).digest('hex')!==permit.report_sha256)fail();}
    finally{if(reportFd!==undefined)fs.closeSync(reportFd);}
    const command='native subagent review';
    const evidence={path:report,sha256:permit.report_sha256,command,result:permit.verdict,verifier:permit.verifier,head_sha:request.head,base_sha:request.base};
    if(!Array.isArray(candidate.facts)||!Array.isArray(candidate.evidence)||Date.parse(permit.expires_at)<=Date.now())fail();
    const updated={...candidate,recorded_at:new Date().toISOString(),
      facts:candidate.facts.includes(command)?candidate.facts:[...candidate.facts,command],evidence:[...candidate.evidence,evidence],
      dod_evidence:{...candidate.dod_evidence,...Object.fromEntries(permit.criteria.map(x=>[x,permit.report_sha256]))}};
    if(!Object.entries(candidate.dod_evidence??{}).every(([key,value])=>updated.dod_evidence[key]===value))fail();
    recording=true;
    let response;
    try {
      response=await fetch(`${api}/api/brain/tasks/${taskId}`,{method:'PATCH',headers:{'content-type':'application/json'},
        body:JSON.stringify({result:{ship_candidate:updated}}),redirect:'error',
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(Math.min(120000,remaining()))])});
    } catch { /* 回执丢失时只读确认，不重发。 */ }
    if(response?.status>=400&&response.status<500)fail();
    if(controller.signal.aborted)fail();
    while(Date.now()<deadline&&!controller.signal.aborted){const next=await taskRead(),c=next.result?.ship_candidate;
      if(c&&hash(c)!==old.candidate_sha256){const proof=await read(capUrl),p=proof?.candidate;
        if(proof?.schema_version!=='managed-candidate-patch/v1'||proof.task_id!==taskId||proof.run_id!==runId||proof.claimed_by!==owner||proof.claim_epoch!==trusted.claim_epoch||p?.repo!==request.repo||p.branch!==trusted.branch||p.pr_number!==request.pr||p.pr_url!==trusted.pr_url||p.head_sha!==request.head||p.main_sha!==request.base||p.pr_base_sha!==old.pr_base_sha||p.candidate_sha256!==hash(c)
          ||p.candidate_sha256!==hash(updated))fail();
        if(hash((await taskRead()).result?.ship_candidate)!==p.candidate_sha256)fail();let checkFd;try{checkFd=fs.openSync(report,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(checkFd);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o777)!==0o400||st.size>1048576||createHash('sha256').update(fs.readFileSync(checkFd)).digest('hex')!==permit.report_sha256)fail();}finally{if(checkFd!==undefined)fs.closeSync(checkFd);}
        return {status:'review_attached',candidate_sha256:p.candidate_sha256};}
      if(response?.ok)fail();await new Promise(resolve=>setTimeout(resolve,Math.min(pollMs,Math.max(0,deadline-Date.now()))));
    }
    fail();
  } finally {if(monitor)clearInterval(monitor);controller.abort();}
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--managed-pr-request') {
  const [output,root,api,taskId,runId,owner,raw]=process.argv.slice(3);let fd;
  try{fd=fs.openSync(output,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||st.nlink!==1||st.size>1024)throw Error();const action=JSON.parse(fs.readFileSync(fd,'utf8')).action;fs.closeSync(fd);fd=undefined;
    const args={output,root,api,taskId,runId,owner,trusted:JSON.parse(raw)};const result=action==='request_attach_review'?await attachManagedReview(args):action==='request_merge'?await shipManagedPr(args):null;
    if(result?.status==='review_attached')fs.writeFileSync(path.join(path.dirname(output),'.review-attached'),result.candidate_sha256+'\n',{flag:'wx',mode:0o600});
    else process.exitCode=1;console.log(JSON.stringify(result));
  }catch{console.error('managed_request_unconfirmed');process.exitCode=1;}finally{if(fd!==undefined)fs.closeSync(fd);}
}

function observeRefreshedPr(trusted) {
  const bytes=execFileSync('gh',['pr','view',String(trusted.pr_number),'--repo',trusted.repo,'--json','number,url,state,headRefOid'],{timeout:20000,maxBuffer:1048576});
  const observed=JSON.parse(bytes.toString('utf8'));
  if(observed.number!==trusted.pr_number||observed.url!==trusted.pr_url||observed.state!=='OPEN'||observed.headRefOid!==trusted.head_sha)throw Error('managed_candidate_observation_unconfirmed');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'managed-pr-refresh-')),file=path.join(dir,'pr.json');
  fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});
  return {path:file,sha256:createHash('sha256').update(bytes).digest('hex'),command:'gh pr view --json number,url,state,headRefOid',result:'OBSERVED'};
}
export async function rebindManagedCandidate({api,taskId,runId,owner,trusted,main,waitBudgetMs=150000,pollMs=1000,taskPollMs=5000,observe=observeRefreshedPr}) {
  const fail=()=>{throw Error('managed_candidate_rebind_unconfirmed');},sha=/^[a-f0-9]{64}$/,oid=/^[a-f0-9]{40}$/,uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if(!/^https?:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/.test(api)||!uuid.test(taskId)||!uuid.test(runId)||!oid.test(main)||trusted.task_id!==taskId||trusted.run_id!==runId||trusted.claimed_by!==owner)fail();
  const deadline=Date.now()+waitBudgetMs,controller=new AbortController(),remaining=()=>{const ms=deadline-Date.now();if(ms<=0)fail();return ms;};
  const url=`${api}/api/brain/tasks/${taskId}`,capUrl=`${url}/managed-pr-candidate-capability?run_id=${runId}`;
  const read=async target=>{const r=await fetch(target,{redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(Math.min(target===url?10000:120000,remaining()))])});if(r.status!==200)fail();const v=await r.json();if(!v||typeof v!=='object'||Array.isArray(v))fail();return v;};
  const hash=x=>createHash('sha256').update(JSON.stringify(canonicalObservation(x))).digest('hex');let claimedAt,monitor,busy=false;
  const taskRead=async()=>{const t=await read(url);if(t.id!==taskId||t.status!=='in_progress'||t.claimed_by!==owner||!t.claimed_at||(claimedAt!==undefined&&t.claimed_at!==claimedAt)||t.payload?.current_run_id!==runId||t.payload?.branch!==trusted.branch||t.payload?.base_repo!==trusted.repo||t.payload?.base_sha!==trusted.base_sha||t.payload?.stop_requested||t.payload?.cancel_requested||t.payload?.owner_hold||t.managed_delivery?.execution_authority?.state==='blocked'||['expired','released','conflict'].includes(t.managed_delivery?.lease_status)||(t.lease_until!=null&&!(Date.parse(t.lease_until)>Date.now())))fail();claimedAt=t.claimed_at;return t;};
  const checkCap=c=>{if(c.schema_version!=='managed-candidate-patch/v1'||c.task_id!==taskId||c.run_id!==runId||c.claimed_by!==owner||c.claim_epoch!==trusted.claim_epoch)fail();};
  try {
    const before=await taskRead(),old=before.result?.ship_candidate,guard=await read(capUrl),refresh=guard.candidate_refresh,proof=refresh??guard.candidate_rebind;checkCap(guard);
    if(guard.candidate!==null||!proof||!uuid.test(proof.old_run_id??'')||proof.old_run_id===runId||!sha.test(proof.old_candidate_sha256??'')||proof.head_sha!==trusted.head_sha||proof.main_sha!==main
      ||!old||old.schema_version!==1||old.stage!=='candidate'||old.task_id!==taskId||old.current_run_id!==proof.old_run_id||old.actor!==owner||old.repo!==trusted.repo||old.branch!==trusted.branch||old.pr_number!==trusted.pr_number||old.pr_url!==trusted.pr_url||old.pr_state!=='OPEN'||old.merged!==false||hash(old)!==proof.old_candidate_sha256)fail();
    if(refresh) {
      if(Object.keys(proof).sort().join(',')!=='head_sha,main_sha,old_candidate_sha256,old_head_sha,old_run_id,schema_version,update_action_ids'
        ||proof.schema_version!=='managed-candidate-refresh/v1'||proof.old_head_sha!==old.head_sha||old.head_sha===trusted.head_sha
        ||!Array.isArray(proof.update_action_ids)||!proof.update_action_ids.length||!proof.update_action_ids.every(x=>uuid.test(x)))fail();
    } else if(Object.keys(proof).sort().join(',')!=='head_sha,main_sha,old_candidate_sha256,old_run_id,schema_version'
      ||proof.schema_version!=='managed-candidate-rebind/v1'||old.head_sha!==trusted.head_sha)fail();
    const {dod_report_link:_link,dod_report_links:_links,...cleanOld}=old;
    const expected=refresh?{...cleanOld,current_run_id:runId,head_sha:trusted.head_sha,recorded_at:new Date().toISOString(),facts:[],evidence:[await observe(trusted)],dod_evidence:{}}:{...old,current_run_id:runId},expectedHash=hash(expected);
    if(JSON.stringify(canonicalObservation(await read(capUrl)))!==JSON.stringify(canonicalObservation(guard))||hash((await taskRead()).result?.ship_candidate)!==proof.old_candidate_sha256)fail();
    monitor=setInterval(()=>{if(busy)return;busy=true;taskRead().catch(()=>controller.abort()).finally(()=>{busy=false;});},taskPollMs);monitor.unref();
    try {const response=await fetch(url,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({result:{ship_candidate:expected}}),redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(Math.min(120000,remaining()))])});if(response.status>=400&&response.status<500)fail();}
    catch(error){if(controller.signal.aborted||error.message==='managed_candidate_rebind_unconfirmed')throw error;}
    while(Date.now()<deadline&&!controller.signal.aborted){const current=await taskRead(),candidate=current.result?.ship_candidate;
      if(candidate&&hash(candidate)===expectedHash){const cap=await read(capUrl);checkCap(cap);const c=cap.candidate;
        if(!c||c.repo!==trusted.repo||c.branch!==trusted.branch||c.pr_number!==trusted.pr_number||c.pr_url!==trusted.pr_url||c.head_sha!==trusted.head_sha||c.main_sha!==main||c.candidate_sha256!==expectedHash||hash((await taskRead()).result?.ship_candidate)!==expectedHash)fail();
        console.error(`managed_candidate_rebound run=${runId} candidate_sha256=${expectedHash}`);return {status:'rebound',candidate_sha256:expectedHash};}
      if(!candidate||hash(candidate)!==proof.old_candidate_sha256)fail();await new Promise(resolve=>setTimeout(resolve,Math.min(pollMs,remaining())));
    }
    fail();
  } finally {if(monitor)clearInterval(monitor);controller.abort();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--rebind-managed-candidate') {
  const [api,taskId,runId,owner,raw,main]=process.argv.slice(3);
  try{await rebindManagedCandidate({api,taskId,runId,owner,trusted:JSON.parse(raw),main});}catch{console.error('managed_candidate_rebind_unconfirmed');process.exitCode=1;}
}

export async function prepareCiDependencies({project,pr,scope,task,authority,git}) {
  const fail=()=>{throw Error('managed_ci_dependencies_unconfirmed');};
  if(task.task_type!=='codex_dev'||task.executor_kind!=='external-worker'||task.payload.director_request!==true
    ||task.project_id!=='b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1'||task.area_id!=='bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358'
    ||scope.resolver!=='director-cecelia-f1-v1'||scope.status!=='frozen'||scope.domain_version!==1)fail();
  const destination=path.join(project,'node_modules'),names=['package.json','package-lock.json'];
  const clean=()=>{
    if(fs.realpathSync(project)!==project||fs.lstatSync(destination,{throwIfNoEntry:false})
      ||git(project,'rev-parse','HEAD').trim()!==pr.head)fail();
  };
  clean();
  const tree=ref=>git(project,'ls-tree',ref,'--',...names);
  const main=tree(pr.main);
  if(main!==tree(pr.head)||main.match(/^100644 blob [a-f0-9]{40}\t/gm)?.length!==2)fail();
  git(project,'check-ignore','--no-index','-q','node_modules/');
  const stage=fs.mkdtempSync(path.join(path.dirname(project),'.locked-ci-'));
  try {
    for(const name of names)fs.writeFileSync(path.join(stage,name),git(project,'cat-file','blob',pr.main+':'+name),{flag:'wx'});
    const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
    const lock=read(path.join(stage,names[1])),version=read(path.join(stage,names[0])).devDependencies?.esbuild;
    if(!/^\d+\.\d+\.\d+$/.test(version)||lock.packages?.['node_modules/esbuild']?.version!==version)fail();
    const env={PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',HOME:stage,TMPDIR:stage,
      npm_config_cache:path.join(stage,'.cache'),npm_config_logs_dir:path.join(stage,'.logs'),
      npm_config_userconfig:path.join(stage,'user.npmrc'),npm_config_globalconfig:path.join(stage,'global.npmrc')};
    const args=['ci','--include=dev','--ignore-scripts','--workspaces=false','--no-bin-links','--no-audit','--no-fund'];
    const {execFile}=await import('node:child_process'),controller=new AbortController();
    let checking;
    const timer=setInterval(()=>{checking??=authority().catch(()=>controller.abort()).finally(()=>{checking=null;});},10000);
    try {
      await new Promise((resolve,reject)=>execFile('/opt/homebrew/bin/npm',args,{cwd:stage,env,timeout:120000,signal:controller.signal},
        error=>error?reject(Error('managed_ci_install_failed')):resolve()));
    } finally {clearInterval(timer);await checking;}
    if(controller.signal.aborted)fail();
    const modules=path.join(stage,'node_modules');
    const inspect=dir=>{
      const root=fs.lstatSync(dir);
      if(!root.isDirectory()||root.uid!==process.getuid())fail();
      for(const name of fs.readdirSync(dir)){
        const file=path.join(dir,name),stat=fs.lstatSync(file);
        if(stat.isDirectory())inspect(file);
        else if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid())fail();
      }
    };
    inspect(modules);
    if(read(path.join(modules,'esbuild/package.json')).version!==version)fail();
    await authority();clean();
    fs.mkdirSync(destination,{mode:0o700});
    fs.cpSync(modules,destination,{recursive:true,force:false,errorOnExist:true});
    await authority();
    return `当前工作树根 node_modules 已按主线 ${pr.main} 和候选 ${pr.head} 完全相同的根清单及锁文件隔离安装。独验时再次核对两版 SHA 与清单，分别在主线与候选执行同一测试。可将已准备的同源依赖复制到隔离的主线副本，禁止链接或复用旧运行依赖。`;
  } finally {fs.rmSync(stage,{recursive:true,force:true});}
}
