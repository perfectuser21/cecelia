import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createPublicKey, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPotetoQaLedger } from './poteto-qa-ledger.mjs';
import { CECELIA_QA_REPO, createPotetoQaCaseRegistry, selectProtectedCase } from './poteto-qa-cases.mjs';
import { manifestHasQaCase, readCaseAuthorQaManifest, readRegisteredQaRepository } from './poteto-qa-probe.mjs';
import { digest, registerReviewedCases } from './poteto-qa-registrar.mjs';
import { readReplayDiagnostic } from './poteto-qa-registrar-replay.mjs';
import { openReplayCapture, purgeReplayEnvelope } from './poteto-qa-replay-capture.mjs';
import { liveQaStageContext } from './poteto-qa-issuer.mjs';
import { createPotetoQaStageStore, POTETO_QA_STAGE_ROOT, POTETO_QA_STAGE_PUBLIC_KEY,
  verifiedStageEnvelope } from './poteto-qa-stage-store.mjs';

const config='/usr/local/etc/cecelia';
const releases='/usr/local/libexec/cecelia/poteto-qa-releases';
const runDirectory='/usr/local/var/run/cecelia';
const registryPath='/usr/local/var/cecelia/poteto-qa-registrations';
export const defaultRegistrarSocket=path.join(runDirectory,'poteto-qa-registration.sock');
const sizeLimit=360000;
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
export function persistReplayDiagnostic(file, runId, observation, { protect = ownedAncestors } = {}) {
  if (typeof runId !== 'string' || runId.length !== 36 || !taskId.test(runId) || !readReplayDiagnostic(observation)) {
    throw Error('qa_registrar_diagnostic_invalid');
  }
  const { revision, criterion_index, reason } = observation;
  const state = { author_run_id: runId, recorded_at: new Date().toISOString(), revision, criterion_index, reason };
  protect(file);
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

export function registrarReplayResult(code, output, recordFailure) {
  if (code === 65) throw Error('qa_registrar_replay_failed');
  if (code !== 0) {
    if (code === 75 && output.length <= 256 && typeof recordFailure === 'function') {
      try {
        const observation = readReplayDiagnostic(JSON.parse(output));
        if (observation) recordFailure(observation);
      } catch {
        // A local recording failure never establishes that the replay completed.
      }
    }
    throw Error('qa_registrar_replay_unavailable');
  }
  try { return JSON.parse(output); }
  catch { throw Error('qa_registrar_replay_unavailable'); }
}

function runAsQa(binding, brainImage, recordFailure) {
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
      if (size > 20000) { reject(Error('qa_registrar_replay_unavailable')); return; }
      try { resolve(registrarReplayResult(code, Buffer.concat(output).toString('utf8'), recordFailure)); }
      catch (error) { reject(error); }
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(brainImage ? { binding, brainImage } : binding));
  });
}

export function createRegistrarHandler(registerCases, registerStage) {
  let active=false;
  return async (req,res)=>{
    const send=(status,response)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(response));};
    const operation = req.url === '/v1/register' ? registerCases
      : req.url === '/v1/stage' ? registerStage : null;
    if (req.method !== 'POST' || typeof operation !== 'function') return send(404,{error:'not_found'});
    if (active) return send(429,{error:'qa_registrar_busy'});
    active=true;
    try {
      let total=0;const chunks=[];
      for await(const chunk of req) {
        total+=chunk.length;if(total>sizeLimit) return send(413,{error:'qa_registrar_request_too_large'});
        chunks.push(chunk);
      }
      const result=await operation(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      return send(200,result);
    } catch (error) {
      const retryable = ['qa_registrar_replay_unavailable','poteto_qa_ledger_read_unavailable',
        'qa_registrar_maintenance','EIO','ENOSPC','EMFILE','EAGAIN','ECONNRESET','ETIMEDOUT'];
      if (retryable.includes(error.message) || retryable.includes(error.code)
        || error.name==='TimeoutError' || error instanceof TypeError && error.message==='fetch failed') {
        return send(503,{error:'qa_registrar_unavailable'});
      }
      return send(409,{error:'qa_registrar_registration_unconfirmed'});
    } finally {active=false;}
  };
}

const scopeSchema = 'poteto-qa-registrar-scope/v1';
const brainScopeSchema = 'poteto-qa-registrar-scope/v2';
const scopeIdentity = ['repo', 'task_id', 'pr', 'base', 'head'];
const scopeFields = ['schema_version', 'registrar_revision', 'issuer_sha256',
  'launcher_release', 'launcher_sha256', 'operations', 'not_before', 'expires_at', ...scopeIdentity];
const scopeOperations = ['/v1/register', '/v1/stage'];
const maxScopeMs = 24 * 60 * 60 * 1000;
const revision = /^[a-f0-9]{40}$/u;
const checksum = /^[a-f0-9]{64}$/u;
const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const decisionRelease = /^decision-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[A-Za-z0-9._-]{1,80}$/u;
const isText = (pattern, value) => typeof value === 'string' && pattern.test(value);
const exactTime = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(ms) && new Date(ms).toISOString() === value ? ms : NaN;
};

export function registrarInstanceArgument(args, flag = '--registrar-instance') {
  if (args.length === 0 && flag === '--registrar-instance') return undefined;
  if (args.length !== 2 || args[0] !== flag
    || typeof args[1] !== 'string' || args[1].length !== 36 || !taskId.test(args[1])) {
    throw Error('qa_registrar_instance_invalid');
  }
  return args[1];
}

function captureDirectoryFor(instanceId, directory = runDirectory) {
  return path.join(directory, 'poteto-qa-registrar-' + instanceId + '-capture');
}

export function loadScopedRegistrar(instanceId, releaseRoot, {
  readProtected = protectedFile, readIssuer = file => protectedFile(file, { secret: true }),
  socketDirectory = runDirectory,
} = {}) {
  if (registrarInstanceArgument(['--registrar-instance', instanceId]) !== instanceId
    || path.dirname(releaseRoot) !== releases || !revision.test(path.basename(releaseRoot))) {
    throw Error('qa_registrar_instance_invalid');
  }
  const name = 'poteto-qa-registrar-' + instanceId;
  const descriptorPath = path.join(config, name + '.json');
  const bytes = readProtected(descriptorPath);
  const descriptor = JSON.parse(bytes);
  const pinsProbe = descriptor && typeof descriptor === 'object' && Object.hasOwn(descriptor, 'probe_profile_sha256');
  const capturesReplay = descriptor && typeof descriptor === 'object' && Object.hasOwn(descriptor, 'capture_replay_envelope');
  const fields = ['issuer_revision','issuer_sha256','registrar_revision','schema_version',
    ...(pinsProbe ? ['probe_profile_sha256'] : []), ...(capturesReplay ? ['capture_replay_envelope'] : [])].sort().join(',');
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)
    || Object.keys(descriptor).sort().join(',') !== fields
    || (pinsProbe && !isText(checksum, descriptor.probe_profile_sha256))
    || (capturesReplay && descriptor.capture_replay_envelope !== true)
    || descriptor.schema_version !== 'poteto-qa-registrar-instance/v1'
    || descriptor.registrar_revision !== path.basename(releaseRoot)
    || !isText(revision, descriptor.issuer_revision) || !isText(checksum, descriptor.issuer_sha256)) {
    throw Error('qa_registrar_instance_invalid');
  }
  const issuerRoot = path.join(releases, descriptor.issuer_revision);
  const issuerPath = path.join(issuerRoot, 'staging', 'issuer.json');
  for (const [root, sha] of [[releaseRoot, descriptor.registrar_revision], [issuerRoot, descriptor.issuer_revision]]) {
    if (readProtected(path.join(root, 'SOURCE_REVISION')).toString('utf8').trim() !== sha) {
      throw Error('qa_registrar_instance_invalid');
    }
  }
  const probeProfile = pinsProbe ? path.join(releaseRoot, 'staging', 'probe.json') : undefined;
  if (digest(readIssuer(issuerPath)) !== descriptor.issuer_sha256
    || (probeProfile && digest(readProtected(probeProfile)) !== descriptor.probe_profile_sha256)) {
    throw Error('qa_registrar_instance_invalid');
  }
  return Object.freeze({
    instanceId, issuerPath, issuerRevision: descriptor.issuer_revision, issuerSha256: descriptor.issuer_sha256,
    activePath: path.join(config, name + '-launcher.json'), scopePath: path.join(config, name + '-scope.json'),
    socketPath: path.join(socketDirectory, 'poteto-qa-registration-' + instanceId + '.sock'),
    diagnosticPath: path.join(socketDirectory, 'poteto-qa-registrar-' + instanceId + '-last-replay.json'),
    captureDirectory: capturesReplay ? captureDirectoryFor(instanceId, socketDirectory) : undefined,
    probeProfile, probeProfileSha256: descriptor.probe_profile_sha256,
    assertCurrent() {
      if (!bytes.equals(readProtected(descriptorPath))) throw Error('qa_registrar_maintenance');
    },
  });
}

export function createRegistrarRouteGuard({
  releaseRoot, activePath, scopePath, issuerPath, issuerSha256, readProtected, readIssuer,
  instance, launcherIssuerPath, now = Date.now,
}) {
  return (operation, binding, onAuthorized) => {
    const unavailable = () => { throw Error('qa_registrar_maintenance'); };
    let profile;
    try {
      instance?.assertCurrent();
      profile = JSON.parse(readProtected(activePath));
    } catch { unavailable(); }
    const launcherRelease = profile?.release;
    if (!instance && launcherRelease === path.join(releaseRoot, 'launcher')
      && profile.launcher === path.join(launcherRelease, 'run-poteto-qa')) return;

    let scope;
    try { scope = JSON.parse(readProtected(scopePath)); }
    catch { unavailable(); }
    const brainScope = scope?.schema_version === brainScopeSchema;
    const operations = instance?.probeProfile ? [...scopeOperations, '/v1/verify'] : scopeOperations;
    const fields = brainScope ? [...scopeFields, 'brain_image'] : scopeFields;
    const activeAt = now();
    const starts = exactTime(scope?.not_before);
    const expires = exactTime(scope?.expires_at);
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)
      || Object.keys(scope).length !== fields.length || !fields.every(field => Object.hasOwn(scope, field))
      || (!brainScope && scope.schema_version !== scopeSchema)
      || (brainScope && !isText(/^sha256:[a-f0-9]{64}$/u, scope.brain_image)) || scope.registrar_revision !== path.basename(releaseRoot)
      || typeof launcherRelease !== 'string' || scope.launcher_release !== launcherRelease
      || path.normalize(launcherRelease) !== launcherRelease || path.basename(launcherRelease) !== 'launcher'
      || path.dirname(path.dirname(launcherRelease)) !== path.dirname(releaseRoot)
      || !decisionRelease.test(path.basename(path.dirname(launcherRelease)))
      || (instance && !path.basename(path.dirname(launcherRelease)).startsWith('decision-' + instance.instanceId + '-'))
      || profile.launcher !== path.join(launcherRelease, 'run-poteto-qa')
      || scope.issuer_sha256 !== issuerSha256 || !isText(checksum, scope.issuer_sha256)
      || !isText(checksum, scope.launcher_sha256) || profile.sha256 !== scope.launcher_sha256
      || profile.artifacts?.['run-poteto-qa'] !== scope.launcher_sha256
      || !(Number.isSafeInteger(activeAt) && starts <= activeAt && activeAt < expires && expires - starts <= maxScopeMs)
      || !Array.isArray(scope.operations) || scope.operations.length === 0
      || scope.operations.length > operations.length
      || new Set(scope.operations).size !== scope.operations.length
      || !scope.operations.every(route => operations.includes(route))
      || scope.repo !== CECELIA_QA_REPO || !isText(taskId, scope.task_id)
      || !Number.isSafeInteger(scope.pr) || scope.pr < 1
      || !isText(revision, scope.base) || !isText(revision, scope.head) || scope.base === scope.head) unavailable();

    let intact;
    try {
      const issuer = readIssuer(issuerPath);
      intact = digest(readProtected(profile.launcher)) === scope.launcher_sha256
        && digest(issuer) === scope.issuer_sha256;
      if (instance && intact) {
        const copyPath = path.join(path.dirname(launcherRelease), 'staging', 'issuer.json');
        const copy = readProtected(copyPath);
        intact = (launcherIssuerPath === undefined || launcherIssuerPath === copyPath)
          && (instance.probeProfile
            ? digest(readProtected(instance.probeProfile)) === instance.probeProfileSha256
              && isDeepStrictEqual(JSON.parse(copy), { ...JSON.parse(issuer), probe_profile: instance.probeProfile })
            : digest(copy) === scope.issuer_sha256);
      }
    } catch { unavailable(); }
    if (!intact) unavailable();
    if (!scope.operations.includes(operation) || !scopeIdentity.every(field => binding?.[field] === scope[field])) {
      throw Error('qa_registrar_scope_denied');
    }
    onAuthorized?.(expires);
    return brainScope ? scope.brain_image : undefined;
  };
}

export function createStageRegistration({ ledger, publicKey, store, readCase, ensureActive, reviewer }) {
  return async envelope => {
    const review = verifiedStageEnvelope(envelope, publicKey);
    ensureActive(review);
    const { task_id, repo, pr, base, head, criteria_sha256 } = review;
    if (repo !== CECELIA_QA_REPO) throw Error('qa_registrar_stage_delivery_unsupported');
    if (review.reviewer !== reviewer) throw Error('qa_registrar_stage_reviewer_invalid');
    const [task, pull] = await Promise.all([ledger.readTask(task_id), ledger.readPullRequest(repo, pr)]);
    const context = liveQaStageContext(task, { task_id, repo, pr, base, head, criteria_sha256 }, pull);
    if (review.pending_criteria.some(criterion => {
      const key = { repo, task_id, criterion, candidate_revision: head };
      return selectProtectedCase(repo, criterion, null, key) || readCase(key);
    })) throw Error('qa_registrar_pre_merge_case_present');
    ensureActive(review);
    const { receipt_sha256 } = store.register(envelope, context);
    return { receipt_sha256 };
  };
}

export function createProductionRegistration(instanceId) {
  if (process.getuid?.()!==0) throw Error('qa_registrar_root_required');
  const activePath=path.join(config,'poteto-qa-launcher.json');
  const self=fileURLToPath(import.meta.url);
  const releaseRoot=path.resolve(path.dirname(self),'../../../..');
  if (path.dirname(releaseRoot)!==releases || !/^[a-f0-9]{40}$/.test(path.basename(releaseRoot))) {
    throw Error('qa_registrar_release_invalid');
  }
  const instance = instanceId === undefined ? undefined : loadScopedRegistrar(instanceId, releaseRoot);
  const cfg=JSON.parse(protectedFile(path.join(config,'poteto-qa-case-registration.json')));
  if (!Array.isArray(cfg.after_merge) || !cfg.after_merge.every(v=>typeof v==='string')
    || cfg.release !== (instance?.issuerRevision ?? path.basename(releaseRoot))) {
    throw Error('qa_registrar_config_invalid');
  }
  const key=createPublicKey(protectedFile(POTETO_QA_STAGE_PUBLIC_KEY));
  const ledger=createPotetoQaLedger({brainUrl:'http://127.0.0.1:5221',
    brainToken:protectedFile(path.join(config,'poteto-qa-brain-token'),{secret:true}).toString().trim(),
    githubToken:protectedFile(path.join(config,'poteto-qa-github-token'),{secret:true}).toString().trim()});
  const registry=createPotetoQaCaseRegistry({root:registryPath,lookupRegisteredRepo:readRegisteredQaRepository});
  const stageStore = createPotetoQaStageStore({ root: POTETO_QA_STAGE_ROOT, publicKey: key });
  const issuerPath = instance?.issuerPath ?? path.join(releaseRoot, 'staging', 'issuer.json');
  const readIssuer = file => protectedFile(file, { secret: true });
  const issuer = readIssuer(issuerPath);
  const stageReviewer = JSON.parse(issuer).actor;
  const ensureActive = createRegistrarRouteGuard({ releaseRoot,
    activePath: instance?.activePath ?? activePath, issuerPath,
    scopePath: instance?.scopePath ?? path.join(config, 'poteto-qa-registrar-scope.json'),
    issuerSha256: instance?.issuerSha256 ?? digest(issuer), readProtected: protectedFile, readIssuer, instance,
  });
  const authorizeCases = (binding, onAuthorized) => ensureActive('/v1/register', binding, onAuthorized);
  let replayCapture;
  if (instance?.captureDirectory) {
    try { replayCapture = openReplayCapture(instance.captureDirectory, { protect: ownedAncestors }); }
    catch { /* An untrusted diagnostic path disables only optional capture. */ }
  }
  const authorizeStage = binding => ensureActive('/v1/stage', binding);
  const readCase = request => {
    if (manifestHasQaCase(readCaseAuthorQaManifest(request.repo), request)) return true;
    try { return registry.read(request).registration; }
    catch (error) {
      if (error.message === 'poteto_qa_case_unknown') return null;
      throw error;
    }
  };
  const fixtures=path.join(path.dirname(registryPath),'poteto-qa-reviewed-fixtures');
  fs.mkdirSync(fixtures,{recursive:true,mode:0o700});
  ownedAncestors(path.join(fixtures,'probe'));
  const save=entry=>{
    const {registration:r,case:c}=entry;
    if (cfg.after_merge.includes(r.criterion)) throw Error('qa_registrar_post_merge_reserved');
    const fixture=path.join(fixtures,c.fixture_sha256+'.js');
    try{fs.writeFileSync(fixture,c.fixtureBytes,{flag:'wx',mode:0o600});}
    catch(e){if(e.code!=='EEXIST')throw e;}
    if(!protectedFile(fixture).equals(c.fixtureBytes)) throw Error('qa_registrar_fixture_changed');
    return registry.register({repo:r.repo,task_id:r.task_id,criterion:r.criterion,candidate_revision:r.candidate_revision,
      case_id:c.id,argv:c.argv,fixture,...(c.runtime && { runtime: c.runtime })});
  };
  const registerCases = envelope=>{
    return registerReviewedCases({envelope,key,ledger,save,authorize:authorizeCases,replay:async (r, _entries, brainImage)=>{
      if(r.proposals.some(p=>cfg.after_merge.includes(p.criterion))) throw Error('qa_registrar_post_merge_reserved');
      if (r.repo === CECELIA_QA_REPO) {
        const [task, pull] = await Promise.all([ledger.readTask(r.task_id), ledger.readPullRequest(r.repo, r.pr)]);
        const stage = stageStore.read(liveQaStageContext(task, r, pull));
        if (r.proposals.some(p => stage?.pending_criteria.includes(p.criterion))) {
          throw Error('qa_registrar_post_merge_reserved');
        }
      }
      let expiresAt;
      if (authorizeCases(r, expires => { expiresAt = expires; }) !== brainImage) throw Error('qa_registrar_maintenance');
      if (replayCapture) {
        try { replayCapture.capture(envelope, expiresAt); }
        catch { /* An unavailable diagnostic store does not change the replay contract. */ }
      }
      const recordFailure = instance ? observation => persistReplayDiagnostic(instance.diagnosticPath,
        r.author_run_id, observation) : undefined;
      return runAsQa(r, brainImage, recordFailure);
    }});
  };
  return { socketPath: instance?.socketPath ?? defaultRegistrarSocket, scoped: Boolean(instance), replayCapture,
    registerCases, registerStage: createStageRegistration({
    ledger, publicKey: key, store: stageStore, ensureActive: authorizeStage, readCase, reviewer: stageReviewer,
  }) };
}

function setRegistrarSocketPermissions(socketPath) {
  const gid=Number(execFileSync('/usr/bin/id',['-g','_cecelia'],{encoding:'utf8'}).trim());
  fs.chownSync(socketPath,0,gid);
  fs.chmodSync(socketPath,0o660);
}

export async function listenRegistrar({ socketPath, registerCases, registerStage, scoped,
  protectSocket = ownedAncestors, setSocketPermissions = setRegistrarSocketPermissions }) {
  protectSocket(socketPath);
  const entry = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (entry) {
    if (scoped || !entry.isSocket() || entry.uid !== 0) throw Error('qa_registrar_socket_conflict');
    // Keep the default launchd service's handling of a stale socket.
    const live=await new Promise((resolve,reject)=>{
      const probe=net.connect(socketPath);
      probe.once('connect',()=>{probe.destroy();resolve(true);});
      probe.once('error',e=>e.code==='ECONNREFUSED'?resolve(false):reject(e));
    });
    if(live) throw Error('qa_registrar_already_running');
    fs.unlinkSync(socketPath);
  }
  const server=http.createServer({requestTimeout:300000,headersTimeout:10000},createRegistrarHandler(registerCases, registerStage));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      try { setSocketPermissions(socketPath); resolve(); }
      catch (error) { server.close(() => reject(error)); }
    });
  });
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const args = process.argv.slice(2);
  if (args[0] === '--purge-replay-envelope') {
    if (process.getuid?.() !== 0) throw Error('qa_registrar_root_required');
    const instanceId = registrarInstanceArgument(args, '--purge-replay-envelope');
    const purged = purgeReplayEnvelope(captureDirectoryFor(instanceId), { protect: ownedAncestors });
    process.stdout.write(JSON.stringify({ purged }) + '\n');
  } else {
    const instanceId = registrarInstanceArgument(args);
    const registration = createProductionRegistration(instanceId);
    process.umask(0o077);
    const server = await listenRegistrar(registration);
    if (registration.replayCapture) {
      const cleanup = () => {
        registration.replayCapture.close();
        try { registration.replayCapture.purge(); } catch { /* Explicit root cleanup reports path errors. */ }
      };
      process.once('exit', cleanup);
      for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
        cleanup();
        server.close();
      });
    }
  }
}
