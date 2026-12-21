import { mixedPlan } from './poteto-qa-mixed-plan.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createPublicKey, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPotetoQaLedger } from './poteto-qa-ledger.mjs';
import { CECELIA_QA_REPO, createPotetoQaCaseRegistry, selectProtectedCase } from './poteto-qa-cases.mjs';
import { manifestHasQaCase, readCaseAuthorQaManifest, readRegisteredQaRepository } from './poteto-qa-probe.mjs';
import { registerReviewedCases, replayExitFailure } from './poteto-qa-registrar.mjs';
import { liveQaStageContext, usesScopedQaStage } from './poteto-qa-issuer.mjs';
import { createPotetoQaStageStore, POTETO_QA_STAGE_ROOT, POTETO_QA_STAGE_PUBLIC_KEY,
  verifiedStageEnvelope } from './poteto-qa-stage-store.mjs';
import { createStageDecisionJournal, verifyStageDecisionEnvelope, POTETO_QA_STAGE_DECISION_ROOT } from './poteto-qa-stage-decision.mjs';
import { collectStageMaterials, readApplicableStage } from './poteto-qa-stage-sampling.mjs';
import { isDeepStrictEqual } from 'node:util';

const config='/usr/local/etc/cecelia';
const registryPath='/usr/local/var/cecelia/poteto-qa-registrations';
const socket='/usr/local/var/run/cecelia/poteto-qa-registration.sock';
const sizeLimit=360000;
const auditStages=new Set(['REGISTER','STAGE','REQUEST_PARSE','REVIEW_ENVELOPE','LIVE_AUTHORITY',
  'CASE_BUILD','STAGE_POLICY','REPLAY','RESULT_VERIFY','SAVE','BUSY','REQUEST_SIZE']);
const auditOutcomes=new Set(['REJECTED','UNAVAILABLE']);
function resultDiagnostic(stage,outcome,detail) {
  if (stage!=='RESULT_VERIFY' || outcome!=='REJECTED' || !detail) return {};
  const {failure,case_index,base_exit,head_exit}=detail;
  if (failure==='COUNT') return {failure};
  if (!Number.isInteger(case_index) || case_index<0 || case_index>=64) return {};
  if (failure==='IDENTITY' || failure==='INVALID_EXIT') return {failure,case_index};
  if (!['BASE','HEAD','BOTH'].includes(failure)
      || replayExitFailure(base_exit,head_exit)!==failure) return {};
  return {failure,case_index,base_exit,head_exit};
}

function ownedAncestors(file) {
  let dir=path.dirname(file);
  if (!path.isAbsolute(dir) || fs.realpathSync(dir)!==dir) throw Error('qa_registrar_path_untrusted');
  while (true) {
    const s=fs.lstatSync(dir);
    if (!s.isDirectory() || s.uid!==0 || s.mode&0o022) throw Error('qa_registrar_path_untrusted');
    const parent=path.dirname(dir);
    if (parent===dir) return;
    dir=parent;
  }
}
function protectedFile(file,{secret=false}={}) {
  if (!path.isAbsolute(file) || fs.realpathSync(file)!==path.join(fs.realpathSync(path.dirname(file)),path.basename(file))) throw Error('qa_registrar_file_invalid');
  ownedAncestors(file);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {
    const s=fs.fstatSync(fd);
    // Existing QA credentials are owned by either root or its independent service account.
    const allowed=secret?[0,Number(execFileSync('/usr/bin/id',['-u','_cecelia'],{encoding:'utf8'}).trim())]:[0];
    if (!s.isFile() || s.nlink!==1 || !allowed.includes(s.uid) || (s.mode&(secret?0o077:0o022)) || s.size>65536) throw Error('qa_registrar_file_invalid');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
function runAsQa(binding) {
  const runner=fileURLToPath(new URL('./poteto-qa-registrar-replay.mjs',import.meta.url));
  protectedFile(runner);
  return new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/sudo',['-n','-H','-u','_cecelia','--',process.execPath,runner],{
      cwd:'/',stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin'}});
    const output=[]; let size=0;
    const timer=setTimeout(()=>child.kill('SIGKILL'),300000);
    child.stdout.on('data',chunk=>{size+=chunk.length;if(size>20000){child.kill('SIGKILL');return;}output.push(chunk);});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',code=>{
      clearTimeout(timer);
      if(code!==0 || size>20000){
        reject(Error(code===65 ? 'qa_registrar_replay_failed' : 'qa_registrar_replay_unavailable'));
        return;
      }
      try {resolve(JSON.parse(Buffer.concat(output).toString('utf8')));} catch {reject(Error('qa_registrar_replay_unavailable'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(binding));
  });
}

export function createAuditWriter(file, {ownerUid=0, ensureParents=ownedAncestors}={}) {
  return record=>{
    if (!auditStages.has(record.stage) || !auditOutcomes.has(record.outcome)) throw Error('qa_registrar_audit_invalid');
    ensureParents(file);
    const flags=fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
    let fd=fs.openSync(file,flags,0o600);
    try {
      const stat=fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid!==ownerUid || stat.nlink!==1 || stat.mode&0o077) throw Error('qa_registrar_audit_unprotected');
      const line=JSON.stringify({time:new Date().toISOString(),event_id:randomUUID(),stage:record.stage,outcome:record.outcome,
        ...resultDiagnostic(record.stage,record.outcome,record)})+'\n';
      if (stat.size+Buffer.byteLength(line)>1048576) {
        const archive=file+'.1';
        const previous=fs.lstatSync(archive,{throwIfNoEntry:false});
        if (previous && (!previous.isFile() || previous.uid!==ownerUid || previous.nlink!==1 || previous.mode&0o077)) {
          throw Error('qa_registrar_audit_unprotected');
        }
        fs.renameSync(file,archive);
        fs.closeSync(fd);
        fd=null;
        fd=fs.openSync(file,flags|fs.constants.O_EXCL,0o600);
      }
      fs.writeSync(fd,line);
    } finally {if(fd!==null)fs.closeSync(fd);}
  };
}

export function createRegistrarHandler(registerCases, registerStage, {audit=()=>{}, registerDecision}={}) {
  let active=false;
  const auditFailure=(stage,outcome,detail)=>{
    try {audit({stage,outcome,...resultDiagnostic(stage,outcome,detail)});} catch {
      try {process.stderr.write('qa_registrar_audit_unavailable\n');} catch {}
    }
  };
  return async (req,res)=>{
    const send=(status,response)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(response));};
    const operation = req.url === '/v1/register' ? registerCases
      : req.url === '/v1/stage' ? registerStage : req.url === '/v1/stage-decision' ? registerDecision : null;
    if (req.method !== 'POST' || typeof operation !== 'function') return send(404,{error:'not_found'});
    if (active) {auditFailure('BUSY','REJECTED');return send(429,{error:'qa_registrar_busy'});}
    active=true;
    let stage=req.url==='/v1/register'?'REGISTER':'STAGE';
    let detail;
    const setStage=(value,diagnostic)=>{
      if (auditStages.has(value)) {stage=value;detail=diagnostic;}
    };
    try {
      let total=0;const chunks=[];
      for await(const chunk of req) {
        total+=chunk.length;if(total>sizeLimit) {auditFailure('REQUEST_SIZE','REJECTED');return send(413,{error:'qa_registrar_request_too_large'});}
        chunks.push(chunk);
      }
      const initialStage=stage;
      stage='REQUEST_PARSE';
      const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      stage=initialStage;
      const result=await operation(input,setStage);
      return send(200,result);
    } catch (error) {
      const retryable = ['qa_registrar_replay_unavailable','poteto_qa_ledger_read_unavailable',
        'qa_registrar_maintenance','EIO','ENOSPC','EMFILE','EAGAIN','ECONNRESET','ETIMEDOUT'];
      const unavailable=retryable.includes(error.message) || retryable.includes(error.code)
        || error.name==='TimeoutError' || error instanceof TypeError && error.message==='fetch failed';
      auditFailure(stage,unavailable?'UNAVAILABLE':'REJECTED',detail);
      if (unavailable) {
        return send(503,{error:'qa_registrar_unavailable'});
      }
      return send(409,{error:'qa_registrar_registration_unconfirmed'});
    } finally {active=false;}
  };
}

function requireWorkspaceStage(context, review) {
  if (context.identity.repo !== CECELIA_QA_REPO
    && !context.stagePending.every(item => review?.pending_criteria.includes(item))) {
    throw Error('qa_registrar_stage_delivery_unsupported');
  }
}

export function createStageRegistration({ ledger, publicKey, store, journal, readCase, ensureActive, reviewer }) {
  return async (envelope,stage=()=>{}) => {
    ensureActive();
    stage('REVIEW_ENVELOPE');
    const review = verifiedStageEnvelope(envelope, publicKey);
    stage('STAGE_POLICY');
    const { task_id, repo, pr, base, head, criteria_sha256 } = review;
    if (!usesScopedQaStage(review)) throw Error('qa_registrar_stage_delivery_unsupported');
    if (review.reviewer !== reviewer) throw Error('qa_registrar_stage_reviewer_invalid');
    stage('LIVE_AUTHORITY');
    const [task, pull] = await Promise.all([ledger.readTask(task_id), ledger.readPullRequest(repo, pr)]);
    stage('STAGE_POLICY');
    const context = liveQaStageContext(task, { task_id, repo, pr, base, head, criteria_sha256 }, pull);
    requireWorkspaceStage(context, review);
    if (repo === CECELIA_QA_REPO && journal) {
      const decision = journal.read(context)?.decision;
      if (!decision || !['reviewer', 'review_thread_id', 'issued_at', 'pending_criteria'].every(key =>
        isDeepStrictEqual(decision[key], review[key]))) throw Error('qa_registrar_stage_decision_missing');
    }
    const plan = mixedPlan(context);
    if (review.pending_criteria.some(criterion => {
      const key = { repo, task_id, criterion, candidate_revision: head };
      return selectProtectedCase(repo, criterion, null, key) || (criterion !== plan?.criterion && readCase(key));
    })) throw Error('qa_registrar_pre_merge_case_present');
    ensureActive();
    stage('SAVE');
    const { receipt_sha256 } = store.register(envelope, context);
    return { receipt_sha256 };
  };
}

export function createStageDecisionRegistration({ ledger, publicKey, journal, readCase, ensureActive, reviewer }) {
  return async (envelope,stage=()=>{}) => {
    ensureActive();
    stage('REVIEW_ENVELOPE');
    const review = verifyStageDecisionEnvelope(envelope, publicKey);
    const { task_id, repo, pr, base, head, criteria_sha256 } = review;
    stage('STAGE_POLICY');
    if (repo !== CECELIA_QA_REPO || review.reviewer !== reviewer) throw Error('qa_registrar_stage_reviewer_invalid');
    stage('LIVE_AUTHORITY');
    const [task, pull] = await Promise.all([ledger.readTask(task_id), ledger.readPullRequest(repo, pr)]);
    stage('STAGE_POLICY');
    const context = liveQaStageContext(task, { task_id, repo, pr, base, head, criteria_sha256 }, pull);
    ensureActive();
    const current = collectStageMaterials(context, readCase);
    stage('SAVE');
    const result = journal.accept(envelope, context, current, reviewer);
    return { receipt_sha256: result.receipt_sha256 };
  };
}

function legacyReserved(cfg, repo, criterion) {
  return repo !== CECELIA_QA_REPO && cfg.after_merge.includes(criterion);
}

export function createRegistrationReplay({cfg,ledger,stageStore,journal,readCase,runAsQa}) {
  return async (r,stage=()=>{})=>{
    stage('STAGE_POLICY');
    if(r.proposals.some(p=>legacyReserved(cfg,r.repo,p.criterion))) throw Error('qa_registrar_post_merge_reserved');
    if (usesScopedQaStage(r)) {
      stage('LIVE_AUTHORITY');
      const [task, pull] = await Promise.all([ledger.readTask(r.task_id), ledger.readPullRequest(r.repo, r.pr)]);
      stage('STAGE_POLICY');
      const context = liveQaStageContext(task, r, pull);
      let stageResult;
      if (r.repo === CECELIA_QA_REPO) {
        stageResult = journal
          ? readApplicableStage(context, { journal, readCase, readStageApproval: stageStore.read })
          : stageStore.read(context);
      } else if (context.stagePending.length) {
        stageResult = stageStore?.read?.(context);
      }
      requireWorkspaceStage(context, stageResult);
      const plan = mixedPlan(context);
      if (r.proposals.some(p => p.criterion !== plan?.criterion && stageResult?.pending_criteria.includes(p.criterion))) {
        throw Error('qa_registrar_post_merge_reserved');
      }
    }
    stage('REPLAY');
    return runAsQa(r);
  };
}

export function registrationRequest({registration:r,case:c},fixture) {
  return {repo:r.repo,task_id:r.task_id,criterion:r.criterion,candidate_revision:r.candidate_revision,
    case_id:c.id,argv:c.argv,fixture,...(c.runtime ? {runtime:c.runtime} : {})};
}

export function createProductionRegistration() {
  if (process.getuid?.()!==0) throw Error('qa_registrar_root_required');
  const activePath=path.join(config,'poteto-qa-launcher.json');
  const self=fileURLToPath(import.meta.url);
  const releaseRoot=path.resolve(path.dirname(self),'../../../..');
  const expected='/usr/local/libexec/cecelia/poteto-qa-releases/';
  if (path.dirname(releaseRoot)+'/'!==expected || !/^[a-f0-9]{40}$/.test(path.basename(releaseRoot))) {
    throw Error('qa_registrar_release_invalid');
  }
  const ensureActive=()=>{
    const profile=JSON.parse(protectedFile(activePath));
    if (profile.release!==path.join(releaseRoot,'launcher')) throw Error('qa_registrar_maintenance');
  };
  const cfg=JSON.parse(protectedFile(path.join(config,'poteto-qa-case-registration.json')));
  if (!Array.isArray(cfg.after_merge) || !cfg.after_merge.every(v=>typeof v==='string') || cfg.release!==path.basename(releaseRoot)) {
    throw Error('qa_registrar_config_invalid');
  }
  const key=createPublicKey(protectedFile(POTETO_QA_STAGE_PUBLIC_KEY));
  const ledger=createPotetoQaLedger({brainUrl:'http://127.0.0.1:5221',
    brainToken:protectedFile(path.join(config,'poteto-qa-brain-token'),{secret:true}).toString().trim(),
    githubToken:protectedFile(path.join(config,'poteto-qa-github-token'),{secret:true}).toString().trim()});
  const registry=createPotetoQaCaseRegistry({root:registryPath,lookupRegisteredRepo:readRegisteredQaRepository});
  const stageStore = createPotetoQaStageStore({ root: POTETO_QA_STAGE_ROOT, publicKey: key });
  const journal = createStageDecisionJournal({ root: POTETO_QA_STAGE_DECISION_ROOT, publicKey: key });
  const stageReviewer = JSON.parse(protectedFile(path.join(releaseRoot, 'staging', 'issuer.json'), { secret: true })).actor;
  const readRegisteredCase = request => {
    try { return registry.read(request).registration; }
    catch (error) {
      if (error.message === 'poteto_qa_case_unknown') return null;
      throw error;
    }
  };
  const readCase = request => manifestHasQaCase(readCaseAuthorQaManifest(request.repo), request)
    || readRegisteredCase(request);
  const fixtures=path.join(path.dirname(registryPath),'poteto-qa-reviewed-fixtures');
  fs.mkdirSync(fixtures,{recursive:true,mode:0o700});
  ownedAncestors(path.join(fixtures,'probe'));
  const save=entry=>{
    ensureActive();
    const {registration:r,case:c}=entry;
    if (legacyReserved(cfg,r.repo,r.criterion)) throw Error('qa_registrar_post_merge_reserved');
    const fixture=path.join(fixtures,c.fixture_sha256+'.js');
    try{fs.writeFileSync(fixture,c.fixtureBytes,{flag:'wx',mode:0o600});}
    catch(e){if(e.code!=='EEXIST')throw e;}
    if(!protectedFile(fixture).equals(c.fixtureBytes)) throw Error('qa_registrar_fixture_changed');
    return registry.register(registrationRequest(entry,fixture));
  };
  const replay=createRegistrationReplay({cfg,ledger,stageStore,journal,readCase,runAsQa});
  const registerCases = (envelope,stage=()=>{})=>{
    ensureActive();
    return registerReviewedCases({envelope,key,ledger,save,stage,replay:r=>replay(r,stage)});
  };
  return { registerCases, registerStage: createStageRegistration({
    ledger, publicKey: key, store: stageStore, journal, ensureActive, readCase, reviewer: stageReviewer,
  }), registerDecision: createStageDecisionRegistration({
    ledger, publicKey:key, journal, ensureActive, readCase:readRegisteredCase, reviewer:stageReviewer,
  }) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const { registerCases, registerStage, registerDecision } = createProductionRegistration();
  ownedAncestors(socket);
  if(fs.existsSync(socket)) {
    const stat=fs.lstatSync(socket);
    if(!stat.isSocket() || stat.uid!==0) throw Error('qa_registrar_socket_conflict');
    // launchd supplies a single process; preserve a live incumbent on concurrent startup.
    const net=await import('node:net');
    const live=await new Promise((resolve,reject)=>{
      const probe=net.connect(socket);
      probe.once('connect',()=>{probe.destroy();resolve(true);});
      probe.once('error',e=>e.code==='ECONNREFUSED'?resolve(false):reject(e));
    });
    if(live) throw Error('qa_registrar_already_running');
    fs.unlinkSync(socket);
  }
  process.umask(0o077);
  const auditDir=path.join(path.dirname(registryPath),'poteto-qa-registrar-audit');
  const writeAudit=createAuditWriter(path.join(auditDir,'events'));
  const audit=record=>{
    fs.mkdirSync(auditDir,{recursive:true,mode:0o700});
    ownedAncestors(path.join(auditDir,'events'));
    const stat=fs.lstatSync(auditDir);
    if (!stat.isDirectory() || stat.uid!==0 || stat.mode&0o077) throw Error('qa_registrar_audit_unprotected');
    writeAudit(record);
  };
  const server=http.createServer({requestTimeout:300000,headersTimeout:10000},createRegistrarHandler(registerCases, registerStage,{audit, registerDecision}));
  server.listen(socket,()=>{
    const gid=Number(execFileSync('/usr/bin/id',['-g','_cecelia'],{encoding:'utf8'}).trim());
    fs.chownSync(socket,0,gid);fs.chmodSync(socket,0o660);
  });
}
