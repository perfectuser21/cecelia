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
    if (!s.isFile() || s.uid !== process.getuid() || s.nlink !== 1 || (s.mode & 0o777) !== mode || s.size > maxBytes) fail('invalid_original');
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

async function waitManagedObservation({file,task,trusted,api,taskDirectory,pid,budget=240000,interval=500}) {
  try {
    const c=task.result.ship_candidate, end=Date.now()+budget, id=task.id, run=task.payload.current_run_id;
    if (!uuid.test(id)||!uuid.test(run)||!/^https?:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/.test(api)
      || trusted.task_id!==id || trusted.run_id!==run || trusted.claimed_by!==task.claimed_by || c.actor!==task.claimed_by
      || c.current_run_id!==run || c.task_id!==id || c.repo!=='perfectuser21/cecelia'||c.repo!==trusted.repo
      || c.pr_number!==trusted.pr_number||c.pr_url!==trusted.pr_url||c.branch!==trusted.branch||!Number.isSafeInteger(pid)||pid<=1) fail('identity');
    const digest=hash(JSON.stringify(canonical(c))),signal=AbortSignal.timeout(budget);
    const proof=await retryRead(async()=>{
      const r=await fetch(api+'/api/brain/tasks/'+id+'/managed-pr-review-completion?run_id='+run,
        {redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(120000)])});
      if(r.status===204)return null;
      if(r.status>=500)fail('retry_read');
      if(r.status!==200)fail('review_unconfirmed');
      const value=await r.json();if(!value)fail('review_unconfirmed');return value;
    },signal,interval);
    while(Date.now()<end) {
      process.kill(pid,0);
      const row=JSON.parse(readOriginal(file,0o600,8192).bytes);
      const checked=Date.parse(row.checked_at),expires=Date.parse(row.expires_at),now=Date.now();
      if(row.status==='observed'&&checked<=now&&expires>now+1000&&expires-checked<=20000){
        if(row.schema_version!=='managed-pr-observation/v1'||row.task_id!==id||row.run_id!==run||row.repo!==c.repo
          ||row.branch!==trusted.branch||row.pr_number!==c.pr_number||row.candidate_sha256!==digest||row.head_sha!==c.head_sha
          ||!/^[a-f0-9]{40}$/.test(row.main_sha))fail('identity');
        const report=verifyReviewOriginal(task,taskDirectory,row.main_sha);
        if(proof===null&&!report)return 'required';
        checkCompletion(proof,trusted,digest,row.head_sha,row.main_sha,report);
        return 'consumed';
      }
      await delay(interval,undefined,{signal});
    }
  } catch { /* 未经确认的观察不进入模型。 */ }
  return 'unconfirmed';
}
if(require.main===module&&process.argv[2]==='--wait-observation') {
  const [file,api,raw,pid]=process.argv.slice(3);
  Promise.resolve().then(()=>waitManagedObservation({file,api,trusted:JSON.parse(raw),pid:Number(pid),
    task:JSON.parse(fs.readFileSync(0,'utf8')),taskDirectory:path.resolve(__dirname,'../../../../../..')})).then(state=>{
    if(state==='unconfirmed')fail('observation_unconfirmed');
    console.log(state==='consumed'?'宿主已核实当前候选已消费独验、原认领和报告原件，禁止重复独验或再次录证。':'宿主已核实当前候选尚无已消费独验。');
  }).catch(()=>{console.error('managed_observation_or_review_unconfirmed');process.exitCode=1;});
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
