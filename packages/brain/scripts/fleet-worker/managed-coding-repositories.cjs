'use strict';

const ordinaryCodingRepos = new Set(['perfectuser21/cecelia', 'perfectuser21/zenithjoy-workspace']);

const TOONFLOW = Object.freeze({
  repo: 'perfectuser21/zenithjoy-toonflow',
  registry: 'zenithjoy-toonflow',
  scope: 'toonflow_managed_coding',
  branch: 'master',
  baseRef: 'refs/heads/master',
  codingProfile: 'managed-coding-toonflow',
});

const WORKSPACE_REPO = 'perfectuser21/zenithjoy-workspace';

function supportsProtectedShipping(repo) {
  return repo === TOONFLOW.repo || repo === WORKSPACE_REPO;
}

function supportsOrdinaryManagedCoding(registryRepo) {
  if (typeof registryRepo !== 'string') return false;
  return ordinaryCodingRepos.has(registryRepo.includes('/') ? registryRepo : `perfectuser21/${registryRepo}`);
}

function codingBaseBranch(repo) {
  if (repo === TOONFLOW.repo) return TOONFLOW.branch;
  return ordinaryCodingRepos.has(repo) ? 'main' : null;
}

function hasToonflowCodingScope(scope) {
  return Array.isArray(scope) && scope.length === 1 && scope[0] === TOONFLOW.scope;
}

function matchesToonflowCodingPayload(payload) {
  return payload?.repo === TOONFLOW.registry && payload.base_repo === TOONFLOW.repo
    && payload.base_ref === TOONFLOW.baseRef && hasToonflowCodingScope(payload.map_scope)
    && /^cp-[a-z0-9][a-z0-9_-]{0,119}$/.test(payload.branch ?? '')
    && /^[a-f0-9]{40}$/.test(payload.base_sha ?? '');
}

function matchesToonflowCodingRoute(route) {
  const identity = { repo: route?.payload_repo, base_repo: route?.payload_base_repo, base_ref: route?.payload_base_ref,
    map_scope: route?.map_scope, branch: route?.payload_branch, base_sha: route?.payload_base_sha };
  return matchesToonflowCodingPayload(identity) && route.repo === TOONFLOW.registry
    && route.pipeline === 'agent_development' && route.impact_contract_required === false
    && route.receipt_id != null && route.receipt_id === route.payload_receipt_id
    && route.evidence?.base_ref === identity.base_ref && route.evidence?.base_sha === identity.base_sha
    && route.evidence?.branch === identity.branch;
}

const REGISTERED_PROFILES = Object.freeze({coding: 'managed-coding-registered'});
const FULL_REPO = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
function isRegisteredCodingTask(task) {
  const payload = task?.payload;
  return task?.task_type === 'codex_dev' && payload?.registered_coding === true && FULL_REPO.test(payload?.base_repo) && !codingBaseBranch(payload.base_repo)
    && payload?.work_kind === 'coding_mutation' && typeof payload.base_ref === 'string' && payload.base_ref.startsWith('refs/heads/');
}
function validBaseBranch(value) {
  return typeof value === 'string' && value.length <= 255 && !value.startsWith('-') && value !== '@'
    && !value.includes('..') && !value.includes('@{') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));
}
function resolveRegisteredWorkerBaseBranch(cfg, repo) {
  if (!FULL_REPO.test(repo) || codingBaseBranch(repo) || !Object.hasOwn(cfg?.repositories ?? {}, repo)
    || !Object.hasOwn(cfg?.registered_products ?? {}, repo)) return null;
  const product = cfg.registered_products[repo];
  const location = cfg.repositories[repo];
  if (typeof location !== 'string' || !require('node:path').isAbsolute(location) || !validBaseBranch(product?.base_branch)) return null;
  const commonCredential = product.github_credential === 'worker' && product.github_credential_file === undefined;
  const scopedCredential = product.github_credential === undefined && typeof product.github_credential_file === 'string'
    && require('node:path').isAbsolute(product.github_credential_file);
  return commonCredential || scopedCredential ? product.base_branch : null;
}

function managedRuntimeFailure(payload, cfg = {}) {
  const choices = [payload.executor, payload.pstack_runtime, cfg.pstack_runtime];
  if (choices.includes('cursor')) return { code: 96, reason: 'poteto_cursor_isolation_unsupported' };
  if (choices.some(value => value !== undefined && value !== 'codex'))
    return { code: 97, reason: 'poteto_runtime_not_admitted' };
  return null;
}

module.exports = { managedRuntimeFailure, WORKSPACE_REPO, supportsProtectedShipping, isRegisteredCodingTask, REGISTERED_PROFILES, FULL_REPO, validBaseBranch, resolveRegisteredWorkerBaseBranch, TOONFLOW, codingBaseBranch, supportsOrdinaryManagedCoding, hasToonflowCodingScope, matchesToonflowCodingPayload, matchesToonflowCodingRoute };

// The fixed launcher stages this module under the protected adapter, outside the checkout.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {setTimeout: delay} = require('node:timers/promises');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = code => {throw Error(code);};
function readOriginal(file, mode, maxBytes) {
  const fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid() || s.nlink !== 1 || ![mode].flat().includes(s.mode & 0o777) || s.size > maxBytes) fail('invalid_original');
    return {bytes:fs.readFileSync(fd), ino:s.ino, dev:s.dev, ctime:s.ctimeMs};
  } finally {fs.closeSync(fd);}
}
function verifyReviewOriginal(task, taskDirectory, main) {
  const candidate = task.result.ship_candidate, acceptance = task.result.coding_pathway_selection?.acceptance;
  const reports = candidate.evidence?.filter(item => item.command === 'native subagent review') ?? [];
  if (!reports.length && !Object.keys(candidate.dod_evidence ?? {}).length) return null;
  const item = reports[0];
  if (reports.length !== 1 || !item.verifier || item.verifier === task.claimed_by || !['PASS','PASS+NOTES'].includes(item.result)
    || item.head_sha !== candidate.head_sha || item.base_sha !== main || !/^[a-f0-9]{64}$/.test(item.sha256)
    || !Array.isArray(acceptance) || !acceptance.length || !acceptance.every(key => candidate.dod_evidence?.[key] === item.sha256)) fail('review_changed');
  const dir = path.dirname(item.path);
  if (path.dirname(dir) !== taskDirectory || !uuid.test(path.basename(dir)) || fs.realpathSync(dir) !== dir
    || item.path !== path.join(dir,'.managed-pr-review-'+item.sha256+'.txt')) fail('review_changed');
  const original = readOriginal(item.path,0o400,1048576);
  if (hash(original.bytes) !== item.sha256) fail('review_changed');
  return item.sha256;
}
function transient(error) {
  return error?.name === 'TimeoutError' || error?.message === 'retry_read'
    || ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes(error?.cause?.code);
}
async function retryRead(read, signal, interval) {
  for (let n=0;;n++) {
    signal.throwIfAborted();
    try {return await read();}
    catch (error) {
      if (n >= 2 || !transient(error)) throw error;
      await delay(interval*(n+1),undefined,{signal});
    }
  }
}
function checkCompletion(proof,trusted,digest,head,main,report) {
  if(!report||proof?.schema_version!=='managed-pr-review-completed/v1'||!uuid.test(proof.permit_id)
    ||!['task_id','run_id','claimed_by','claim_epoch','repo','branch','pr_number','pr_url'].every(key=>proof[key]===trusted[key])
    ||proof.candidate_sha256!==digest||proof.head_sha!==head||proof.main_sha!==main||proof.report_sha256!==report)fail('review_changed');
}
module.exports.checkCompletion=checkCompletion;

function checkReviewTask(snapshot,current,trusted) {
  const p=current?.payload,a=current?.managed_delivery?.execution_authority;
  if(current?.id!==trusted.task_id||current.status!=='in_progress'||current.claimed_by!==trusted.claimed_by
    ||typeof trusted.claim_epoch!=='string'||!trusted.claim_epoch.trim()||typeof trusted.claimed_by!=='string'||!trusted.claimed_by.trim()
    ||!current.claimed_at||current.claimed_at!==snapshot.claimed_at||p?.current_run_id!==trusted.run_id
    ||p.branch!==trusted.branch||p.base_repo!==trusted.repo||p.stop_requested||p.owner_hold||p.cancel_requested
    ||a?.state!=='observed_running'||a.claimer!==trusted.claimed_by||a.run_id!==trusted.run_id||a.claim_epoch!==trusted.claim_epoch
    ||['expired','released','conflict'].includes(current.managed_delivery.lease_status)
    ||(current.lease_until!=null&&!(Date.parse(current.lease_until)>Date.now()))
    ||!validCodingModel(p.model,p.reasoning_effort,p.service_tier)||p.service_tier!==snapshot.payload.service_tier
    ||p.model!==snapshot.payload.model||p.reasoning_effort!==snapshot.payload.reasoning_effort
    ||!isDeepStrictEqual(p.director_coding_scope,snapshot.payload.director_coding_scope)
    ||!isDeepStrictEqual(current.result?.ship_candidate,snapshot.result.ship_candidate)
    ||!isDeepStrictEqual(current.result?.coding_pathway_selection,snapshot.result.coding_pathway_selection))fail('review_binding');
}
// 原生 rollout 按线程唯一定位。目录日期可能与运行主机不在同一时区。
// 操作者签认首条设置和末条 turn_context，摘要均包含原始行尾 LF。
function checkReviewRollout(permit,home) {
  const reject=()=>fail('managed_review_unconfirmed');
  try {
    const sessions=path.join(home,'sessions');
    if(!path.isAbsolute(home)||fs.realpathSync(sessions)!==sessions)reject();
    let folders=[sessions];
    for(const pattern of [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/]){
      folders=folders.flatMap(dir=>fs.readdirSync(dir,{withFileTypes:true})
        .filter(e=>e.isDirectory()&&pattern.test(e.name)).map(e=>path.join(dir,e.name)));
    }
    const matches=folders.flatMap(dir=>fs.readdirSync(dir)
      .filter(name=>name.startsWith('rollout-')&&name.endsWith('-'+permit.thread_id+'.jsonl'))
      .map(name=>path.join(dir,name)));
    if(matches.length!==1||fs.realpathSync(matches[0])!==matches[0])reject();
    for(let dir=path.dirname(matches[0]);;dir=path.dirname(dir)){
      const stat=fs.lstatSync(dir);
      if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o022))reject();
      if(dir===home){if(stat.mode&0o077)reject();break;}
      if(dir===path.dirname(dir))reject();
    }
    const {bytes}=readOriginal(matches[0],[0o600,0o644],64*1024*1024);
    const lines=new TextDecoder('utf-8',{fatal:true}).decode(bytes).split('\n');
    if(lines.pop()!=='')reject();
    let meta=false,last,first;
    for(const line of lines){
      const {type,payload:p}=JSON.parse(line);
      if(type==='session_meta'){
        const spawn=p.source?.subagent?.thread_spawn;
        if(meta||p.id!==permit.thread_id||!spawn
          ||!['parent_thread_id','depth','agent_path'].every(key=>spawn[key]===permit[key]))reject();
        meta=true;
      }else if(type==='turn_context'){
        if(!meta||p.model!==permit.model||p.effort!==permit.effort)reject();
        last=hash(line+'\n');
      }else if(type==='event_msg'&&p.type==='thread_settings_applied'){
        const settings=p.thread_settings;
        if(!meta||p.thread_id!==permit.thread_id||settings.model!==permit.model||settings.reasoning_effort!==permit.effort
          ||(permit.service_tier==='fast'?settings.service_tier!=='priority'
            :![undefined,'default'].includes(settings.service_tier)))reject();
        first??=hash(line+'\n');
      }
    }
    if(last!==permit.turn_context_sha256||!first||(permit.service_tier&&first!==permit.thread_settings_sha256))reject();
  }catch{reject();}
}
const managedHome=()=>process.env.POTETO_SERVICE_TIER===undefined?undefined:process.env.CODEX_HOME;
function checkReviewPermit(permit,trusted,head,main,digest,selection,criteria,home=managedHome()) {
  const fast=selection.service_tier==='fast';
  const keys='agent_path,branch,claim_epoch,claimed_by,criteria,depth,effort,expires_at,head_sha,main_sha,model,old_candidate_sha256,parent_thread_id,permit_id,pr_number,pr_url,repo,report_sha256,run_id,schema_version,'+(fast?'service_tier,':'')+'task_id,thread_id,'+(fast?'thread_settings_sha256,':'')+'turn_context_sha256,verdict,verifier';
  if(!permit||Object.keys(permit).sort().join(',')!==keys||permit.schema_version!=='managed-pr-review-permit/v1'
    ||!['task_id','run_id','claimed_by','claim_epoch','repo','branch','pr_number','pr_url'].every(key=>permit[key]===trusted[key])
    ||permit.head_sha!==head||permit.main_sha!==main||permit.old_candidate_sha256!==digest
    ||!['permit_id','thread_id','parent_thread_id'].every(key=>uuid.test(permit[key]))||permit.thread_id===permit.parent_thread_id
    ||!['report_sha256','turn_context_sha256'].every(key=>/^[a-f0-9]{64}$/.test(permit[key]))
    ||!Number.isSafeInteger(permit.depth)||permit.depth<1||permit.depth>32||typeof permit.agent_path!=='string'
    ||!permit.agent_path.startsWith('/root/')||permit.agent_path.length>206||/[\x00-\x1f\x7f]/.test(permit.agent_path)||permit.agent_path.includes('..')
    ||typeof permit.expires_at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(permit.expires_at)
    ||!(Date.parse(permit.expires_at)>Date.now())||!validCodingModel(permit.model,permit.effort,permit.service_tier)
    ||permit.service_tier!==selection.service_tier||(fast&&!/^[a-f0-9]{64}$/.test(permit.thread_settings_sha256??''))||permit.model!==selection.model||permit.effort!==selection.effort
    ||typeof permit.verifier!=='string'||!permit.verifier.trim()||permit.verifier===trusted.claimed_by||!['PASS','PASS+NOTES'].includes(permit.verdict)
    ||!Array.isArray(criteria)||!criteria.length||new Set(criteria).size!==criteria.length||!isDeepStrictEqual(permit.criteria,criteria))fail('managed_review_unconfirmed');
  if(fast||home||permit.model.endsWith('-astra'))checkReviewRollout(permit,home);
}
module.exports.checkReviewPermit=checkReviewPermit;

function classifyReview({proof,permit,task,trusted,taskDirectory,digest,row}) {
  const c=task.result.ship_candidate, report=verifyReviewOriginal(task,taskDirectory,row.main_sha);
  if(proof){
    if(permit)fail('conflicting_review');
    checkCompletion(proof,trusted,digest,row.head_sha,row.main_sha,report);
    return 'consumed';
  }
  const runDirectory=path.join(taskDirectory,trusted.run_id);
  if(report||fs.realpathSync(runDirectory)!==runDirectory||!Array.isArray(c.evidence)||c.evidence.length!==1
    ||c.evidence[0]?.result!=='OBSERVED'||c.evidence[0].verifier!=null||!isDeepStrictEqual(c.dod_evidence,{}))fail('review_residue');
  if(permit){
    checkReviewPermit(permit,trusted,row.head_sha,row.main_sha,digest,
      {model:task.payload.model,effort:task.payload.reasoning_effort,service_tier:task.payload.service_tier},task.result.coding_pathway_selection?.acceptance);
    const file=path.join(runDirectory,'.managed-pr-review-'+permit.report_sha256+'.txt');
    if(hash(readOriginal(file,0o400,1048576).bytes)!==permit.report_sha256)fail('review_changed');
    return 'permit_ready';
  }
  if(fs.readdirSync(runDirectory).some(name=>name.startsWith('.managed-pr-review-')||name.startsWith('.managed-review-request-')))fail('review_pending');
  return 'unregistered';
}

async function waitManagedObservation({file,task,trusted,api,taskDirectory,pid,budget=360000,interval=500}) {
  try {
    const c=task.result.ship_candidate, end=Date.now()+budget, id=task.id, run=task.payload.current_run_id;
    if (!uuid.test(id)||!uuid.test(run)||!/^https?:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/.test(api)
      || trusted.task_id!==id || trusted.run_id!==run || trusted.claimed_by!==task.claimed_by || c.actor!==task.claimed_by
      || c.current_run_id!==run || c.task_id!==id || c.repo!=='perfectuser21/cecelia'||c.repo!==trusted.repo
      || c.pr_number!==trusted.pr_number||c.pr_url!==trusted.pr_url||c.branch!==trusted.branch||!Number.isSafeInteger(pid)||pid<=1) fail('identity');
    const digest=hash(JSON.stringify(canonical(c))),signal=AbortSignal.timeout(budget);
    const read=kind=>retryRead(async()=>{
      const suffix=kind?'/managed-pr-review-'+kind+'?run_id='+run:'';
      const r=await fetch(api+'/api/brain/tasks/'+id+suffix,
        {redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(kind?120000:10000)])});
      if(kind&&r.status===204)return null;
      if(r.status>=500)fail('retry_read');
      if(r.status!==200)fail('review_unconfirmed');
      const value=await r.json();if(!value||typeof value!=='object'||Array.isArray(value))fail('review_unconfirmed');return value;
    },signal,interval);
    const pair=()=>Promise.all([read('completion'),read('permit')]);
    checkReviewTask(task,task,trusted);
    const first=await pair();
    checkReviewTask(task,await read(),trusted);
    const [proof,permit]=await pair();
    if(!isDeepStrictEqual(first,[proof,permit]))fail('review_changed');
    checkReviewTask(task,await read(),trusted);
    while(Date.now()<end) {
      process.kill(pid,0);
      const row=JSON.parse(readOriginal(file,0o600,8192).bytes);
      const checked=Date.parse(row.checked_at),expires=Date.parse(row.expires_at),now=Date.now();
      if(row.status==='observed'&&checked<=now&&expires>now+1000&&expires-checked<=20000){
        if(row.schema_version!=='managed-pr-observation/v1'||row.task_id!==id||row.run_id!==run||row.repo!==c.repo
          ||row.branch!==trusted.branch||row.pr_number!==c.pr_number||row.candidate_sha256!==digest||row.head_sha!==c.head_sha
          ||!/^[a-f0-9]{40}$/.test(row.main_sha))fail('identity');
        return classifyReview({proof,permit,task,trusted,taskDirectory,digest,row});
      }
      await delay(interval,undefined,{signal});
    }
  } catch { /* 未经确认的观察不进入模型。 */ }
  return 'unknown';
}
if(require.main===module&&process.argv[2]==='--wait-observation') {
  const [file,api,raw,pid,model,effort]=process.argv.slice(3);
  Promise.resolve().then(()=>{
    const task=JSON.parse(fs.readFileSync(0,'utf8'));
    if((process.env.POTETO_SERVICE_TIER||undefined)!==task.payload.service_tier||model!==task.payload.model||effort!==task.payload.reasoning_effort)fail('selection_changed');
    return waitManagedObservation({file,api,trusted:JSON.parse(raw),pid:Number(pid),task,taskDirectory:path.resolve(__dirname,'../../../../../..')});
  }).then(state=>{
    const instruction={
      consumed:'宿主已核实当前候选已消费独验、原认领和报告原件，禁止重复独验或再次录证。继续按原版 Shipping 核验。',
      permit_ready:'宿主已核实当前独验许可待消费及报告原件。只按当前主线和候选提交 request_attach_review，禁止重新独验、合并或代签。',
      unregistered:`当前主线和候选没有有效独验、待审批请求或待消费许可。立即启动原生 Codex 独验，调用 spawn_agent，显式传入 model=${model}、reasoning_effort=${effort}、fork_turns=none。不得仅汇报状态退出，不得用自测或旧报告替代独验。`,
    }[state];
    if(!instruction)fail('observation_unconfirmed');
    console.log(JSON.stringify({schema_version:'managed-review-state/v1',state})+'\n'+instruction);
  }).catch(()=>{console.error('managed_observation_or_review_unconfirmed state=unknown');process.exitCode=1;});
}
module.exports.waitManagedObservation=waitManagedObservation;
module.exports.retryRead=retryRead;
module.exports.verifyReviewOriginal=verifyReviewOriginal;

async function pollManagedShipping({deadline,taskPollMs,remotePollMs,controller,checkTask,capability,firstCapability,
  view,matching,confirm,assess,intentPath,intentData}) {
  const signal=controller.signal;
  let seen=false, stage='intent_changed', lastFailure=null;
  const stop=reason=>{
    if(signal.reason==='signal')reason='interrupted';
    console.error('managed_shipping_'+reason);
    return {status:'unconfirmed',reason,readiness_seen:seen};
  };
  const original=readOriginal(intentPath,0o600,4096);
  if(original.bytes.toString()!==intentData)return stop(stage);
  const unchanged=()=>{
    stage='intent_changed';
    if(!isDeepStrictEqual(readOriginal(intentPath,0o600,4096),original))fail(stage);
  };
  const pinned=async()=>{
    stage='authority_changed';
    const current=await retryRead(capability,signal,taskPollMs);
    if(!isDeepStrictEqual(current,firstCapability))fail(stage);
  };
  const binding=async()=>{
    stage='binding_lost';
    await retryRead(checkTask,signal,taskPollMs);
    signal.throwIfAborted();unchanged();
  };
  let monitor,checking;
  try {
    monitor=setInterval(()=>{
      checking??=retryRead(checkTask,signal,taskPollMs).catch(()=>controller.abort()).finally(()=>{checking=null;});
    },taskPollMs);
    monitor.unref();
    while(Date.now()<deadline&&!signal.aborted){
      await binding();
      stage='remote_unconfirmed';
      const current=await retryRead(view,signal,taskPollMs);
      if(!matching(current))return stop('remote_changed');
      if(current.state==='MERGED'){
        const landed=await confirm(current);await binding();
        return landed?{...landed,status:'observed_merged'}:stop('merge_unconfirmed');
      }
      if(current.state!=='OPEN'||current.baseRefOid!==firstCapability.candidate.pr_base_sha)return stop('remote_changed');
      await pinned();
      await binding();
      stage='readiness_unconfirmed';
      let expires;
      try {expires=await assess(async()=>{await pinned();stage='readiness_unconfirmed';});}
      catch(error){
        if(stage==='authority_changed')return stop(stage);
        if(error.message==='readiness_changed')return stop('readiness_changed');
        if(lastFailure!==stage)console.error('managed_shipping_readiness_unconfirmed');
        lastFailure=stage;
      }
      await binding();
      if(expires>Date.now()){
        if(!seen||lastFailure)console.log('managed_shipping_readiness_confirmed_read_only');
        seen=true;lastFailure=null;
      }
      await delay(Math.min(remotePollMs,Math.max(0,deadline-Date.now())),undefined,{signal});
    }
  } catch {
    if(Date.now()<deadline)return stop(signal.aborted?(signal.reason==='signal'?'interrupted':'binding_lost'):stage);
  } finally {clearInterval(monitor);controller.abort();await checking;}
  return stop(Date.now()<deadline?'binding_lost':'wait_expired');
}
module.exports.pollManagedShipping=pollManagedShipping;

module.exports.runShipping = async (ship,args) => {
  const controller=new AbortController();
  const interrupt=signal=>{
    console.error('managed_shipping_interrupted '+signal);
    controller.abort('signal');
  };
  process.once('SIGTERM',interrupt);process.once('SIGINT',interrupt);
  try {return await ship({...args,controller});}
  finally {process.off('SIGTERM',interrupt);process.off('SIGINT',interrupt);}
};


function validCodingModel(model, effort, tier) {
  return ['gpt-6.1-terra','gpt-6.1-sol','gpt-6.2-sol','gpt-6.3-astra','gpt-6.2-astra','gpt-6-astra'].includes(model)
    && (tier===undefined||tier==='fast')
    && ['medium','high','xhigh'].includes(effort);
}
module.exports.validCodingModel = validCodingModel;
module.exports.workerSelection = function(payload, fallback) {
  const {model='gpt-6.1-terra',reasoning_effort:effort=fallback,service_tier}=payload;
  const request=payload.director_request_options;
  if(!validCodingModel(model,effort,service_tier)||service_tier!==request?.service_tier
    ||((model.endsWith('-astra')||service_tier)&&(payload.director_request!==true||!request))
    ||(model.endsWith('-astra')&&request.model!==model)
    ||(request?.model!==undefined&&request.model!==model)
    ||(request?.reasoning_effort!==undefined&&request.reasoning_effort!==effort))fail('poteto_model_selection_invalid');
  return {model,effort,...(service_tier&&{service_tier})};
};

// 同一受管账号、同一工作目录和同一 app-server，必须同时确认 hook 信任与实际可用档位。
module.exports.verifyManagedRuntime = function(bin, home, cwd, checkHook) {
  const {CODEX_MODEL:model,CODEX_REASONING_EFFORT:effort} = process.env;
  const tier=process.env.POTETO_SERVICE_TIER||undefined;
  if (!validCodingModel(model, effort, tier)) fail('coding_managed_model_selection_invalid');
  const child = require('node:child_process').spawn(bin,['app-server'],{
    cwd, env:{...process.env,CODEX_HOME:home}, stdio:['pipe','pipe','ignore'],
  });
  let finished=false, expected=1, buffer='';
  const stop = ok => {
    if (finished) return;
    finished=true;
    clearTimeout(timer);
    child.kill();
    if (!ok) process.exitCode=1;
  };
  const timer=setTimeout(()=>stop(false),10000);
  for (const emitter of [child,child.stdin,child.stdout]) emitter.on('error',()=>stop(false));
  child.on('exit',()=>stop(false));
  const send=(id,method,params)=>child.stdin.write(JSON.stringify({id,method,params})+'\n');
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',chunk=>{
    buffer+=chunk;
    if(buffer.length>1048576)return stop(false);
    let pos;
    while(!finished&&(pos=buffer.indexOf('\n'))>=0) {
      try {
        const message=JSON.parse(buffer.slice(0,pos));buffer=buffer.slice(pos+1);
        if(message.id===undefined)continue;
        if(message.id!==expected++||message.error||!message.result)return stop(false);
        if(message.id===1) send(2,'hooks/list',{cwds:[cwd]});
        else if(message.id===2) {
          checkHook(message.result);
          send(3,'model/list',{limit:100});
        } else {
          const {data,nextCursor}=message.result;
          const rows=data.filter(row=>row.id===model||row.model===model);
          const [row]=rows;
          const fast=row?.serviceTiers?.filter(t=>t.id==='priority'||t.name==='Fast');
          const ok=(!tier||(fast?.length===1&&fast[0].id==='priority'&&fast[0].name==='Fast'))
            &&nextCursor===null&&rows.length===1&&row.id===model&&row.model===model&&row.hidden===false
            &&row.supportedReasoningEfforts.some(item=>item.reasoningEffort===effort);
          if(!ok)console.error('coding_managed_model_unavailable');
          stop(ok);
        }
      } catch {stop(false);}
    }
  });
  send(1,'initialize',{clientInfo:{name:'cecelia_validation',title:'Cecelia',version:'1.0'},capabilities:{experimentalApi:true}});
};
