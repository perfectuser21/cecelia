import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sha = /^[a-f0-9]{40}$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const roleLabel = 'com.perfect21.qa.role';
const runLabel = 'com.perfect21.qa.run';
const fail = reason => { throw Error('coding_exit_isolated_' + reason); };
const exact = (value, fields) => Boolean(value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)));

export function validateCodingExitRequest(request, images) {
  if (!exact(request, ['base', 'head']) || !sha.test(request.base ?? '') || !sha.test(request.head ?? '')
    || request.base === request.head || !exact(images, ['baseline', 'candidate', 'postgres', 'verifier'])
    || !Object.values(images).every(value => imageId.test(value ?? ''))) fail('identity_invalid');
  return true;
}

// 仅由受保护外层选择 Git 二进制和仓库，返回值不得取自候选或请求。
export async function readGitMigrationEquivalence(request, { gitBinary, repository } = {}) {
  if (!sha.test(request?.base ?? '') || !sha.test(request?.head ?? '') || request.base === request.head
    || typeof gitBinary !== 'string' || !path.isAbsolute(gitBinary)
    || typeof repository !== 'string' || !path.isAbsolute(repository)) fail('migration_unconfirmed');
  const run = revision => new Promise((resolve,reject) => {
    const child = spawn(gitBinary,['--no-replace-objects','-C',repository,'ls-tree','-r','-z','--full-tree',revision,'--',
      'packages/brain/migrations','packages/brain/src/migrations','packages/brain/src/migrate.js'], {
      env:{ PATH:'/usr/bin:/bin', LANG:'C', GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0' },
      stdio:['ignore','pipe','ignore'],
    });
    const chunks=[]; let size=0, invalid=false;
    const timer=setTimeout(() => { invalid=true; child.kill('SIGKILL'); },15_000);
    child.stdout.on('data',chunk => { size+=chunk.length; if (size>4_000_000) { invalid=true; child.kill('SIGKILL'); } else chunks.push(chunk); });
    child.on('error',() => { invalid=true; });
    child.on('close',code => { clearTimeout(timer); if (invalid || code!==0) reject(Error('git')); else resolve(Buffer.concat(chunks)); });
  });
  let base,head;
  try { [base,head] = await Promise.all([run(request.base),run(request.head)]); } catch { fail('migration_unconfirmed'); }
  const entries=base.toString('utf8').split('\0').filter(Boolean);
  if (!base.equals(head) || !entries.some(line => /^100(?:644|755) blob [a-f0-9]{40,64}\tpackages\/brain\/migrations\//.test(line))
    || !entries.some(line => /^100(?:644|755) blob [a-f0-9]{40,64}\tpackages\/brain\/src\/migrate\.js$/.test(line))
    || entries.some(line => !/^100(?:644|755) blob [a-f0-9]{40,64}\t/.test(line))) fail('migration_unconfirmed');
  const hash=createHash('sha256').update(base).digest('hex');
  return {base:request.base,head:request.head,base_migrations_sha256:hash,head_migrations_sha256:hash};
}

export async function verifyMigrationEquivalence(request, verifier) {
  if (typeof verifier !== 'function') fail('migration_unconfirmed');
  let proof;
  try { proof=await verifier(Object.freeze({base:request.base,head:request.head})); } catch { fail('migration_unconfirmed'); }
  if (!exact(proof,['base','head','base_migrations_sha256','head_migrations_sha256'])
    || proof.base !== request.base || proof.head !== request.head
    || !/^[a-f0-9]{64}$/.test(proof.base_migrations_sha256 ?? '')
    || proof.base_migrations_sha256 !== proof.head_migrations_sha256) fail('migration_unconfirmed');
  return proof.base_migrations_sha256;
}

export function migrationImageForSide(side, images) {
  if (!side || !['baseline','candidate'].includes(side.name) || !imageId.test(images?.baseline ?? '')) fail('migration_unconfirmed');
  return images.baseline;
}

export function buildCodingExitPlan(request, images, runId) {
  validateCodingExitRequest(request, images);
  if (!uuid.test(runId ?? '')) fail('run_invalid');
  const prefix = 'coding-exit-qa-' + runId.replaceAll('-', '');
  const side = (name, revision, image) => {
    const root = prefix + '-' + name;
    const pgVolume = root + '-pg', fleetVolume = root + '-fleet', controlVolume = root + '-control';
    return Object.freeze({ name, revision, image, pgVolume, fleetVolume, controlVolume,
      postgresName:root+'-db', brokerName:root+'-broker',
      runnerMounts:[pgVolume,fleetVolume], observerMounts:[pgVolume,controlVolume],
      labels:{ [runLabel]:runId, [roleLabel]:name } });
  };
  return Object.freeze({ runId, baseline:side('baseline',request.base,images.baseline),
    candidate:side('candidate',request.head,images.candidate), images });
}

function inspectJson(result) {
  if (result?.code !== 0) fail('inspect_unconfirmed');
  try { return JSON.parse(String(result.stdout)); } catch { fail('inspect_invalid'); }
}

function sameLabels(actual, expected) {
  return actual && Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export async function verifyPinnedBrainImage(command, image, revision) {
  if (typeof command !== 'function' || !imageId.test(image ?? '') || !sha.test(revision ?? '')) fail('image_identity_invalid');
  const data = inspectJson(await command(['image','inspect','--format={{json .}}',image]));
  const revisions = (data.Config?.Env ?? []).filter(value => typeof value === 'string' && value.startsWith('GIT_SHA='));
  if (data.Id !== image || revisions.length !== 1 || revisions[0] !== 'GIT_SHA='+revision
    || Object.keys(data.Config?.Volumes ?? {}).length !== 0) fail('image_identity_mismatch');
}

export function verifyContainerIsolation(item, expected) {
  const host = item?.HostConfig;
  if (!item || item.Id !== expected.id || item.Name !== '/'+expected.name || item.Image !== expected.image
    || item.Config?.User !== expected.user || !sameLabels(item.Config?.Labels,expected.labels)
    || !host || host.NetworkMode !== 'none' || host.ReadonlyRootfs !== true || host.Privileged !== false
    || host.Memory !== 805306368 || host.MemorySwap !== 805306368 || host.PidsLimit !== 128
    || host.NanoCpus !== 1000000000
    || !(host.CapDrop ?? []).includes('ALL')
    || JSON.stringify((host.CapAdd ?? []).map(value => value.replace(/^CAP_/,'')).sort()) !== JSON.stringify([...(expected.extraCaps ?? [])].sort())
    || !(host.SecurityOpt ?? []).some(option => /^no-new-privileges(?::true|=true)?$/.test(option))
    || host.PidMode === 'host' || host.IpcMode === 'host' || host.PublishAllPorts !== false
    || (host.Binds ?? []).length !== 0 || (host.Devices ?? []).length !== 0
    || (host.DeviceRequests ?? []).length !== 0 || (host.VolumesFrom ?? []).length !== 0
    || Object.keys(host.PortBindings ?? {}).length !== 0
    || !Array.isArray(item.Mounts) || item.Mounts.length !== expected.mounts.length) fail('container_not_isolated');
  for (const mount of expected.mounts) {
    if (!item.Mounts.some(actual => actual.Type === mount.Type && actual.Destination === mount.Destination
      && actual.RW === mount.RW && (mount.Type === 'volume' ? actual.Name === mount.Name : actual.Source === mount.Source))) {
      fail('container_mount_mismatch');
    }
  }
}

export function createLocalDockerCommand(binary, endpoint) {
  if (typeof binary !== 'string' || !path.isAbsolute(binary)
    || typeof endpoint !== 'string' || !/^unix:\/\/\/[A-Za-z0-9._/-]+$/.test(endpoint)) fail('docker_endpoint_invalid');
  return (args, { stdin, timeoutMs = 30_000 } = {}) => new Promise(resolve => {
    if (!Array.isArray(args) || args.some(value => typeof value !== 'string')
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180_000) fail('docker_command_invalid');
    const child = spawn(binary,['--host',endpoint,...args],{
      env:{ PATH:'/usr/bin:/bin:/usr/local/bin', HOME:process.env.HOME ?? '/tmp', LANG:'C.UTF-8' },
      stdio:['pipe','pipe','pipe'],
    });
    let out = Buffer.alloc(0), err = Buffer.alloc(0), timedOut = false;
    const append = (prior, chunk) => {
      if (prior.length + chunk.length > 1_048_576) { child.kill('SIGKILL'); return prior; }
      return Buffer.concat([prior,chunk]);
    };
    child.stdout.on('data',chunk => { out = append(out,chunk); });
    child.stderr.on('data',chunk => { err = append(err,chunk); });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); },timeoutMs);
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.on('close',code => { clearTimeout(timer); resolve({code:timedOut ? -1 : code ?? -1,stdout:out.toString(),stderr:err.toString()}); });
    child.stdin.end(stdin ?? '');
  });
}

async function attachBroker(binary, endpoint, id, configuration) {
  const child = spawn(binary,['--host',endpoint,'start','--attach','--interactive',id],{
    env:{ PATH:'/usr/bin:/bin:/usr/local/bin', HOME:process.env.HOME ?? '/tmp', LANG:'C.UTF-8' },
    stdio:['pipe','pipe','pipe'],
  });
  let output = '', settled = false;
  const done = new Promise(resolve => {
    child.on('error', () => resolve(-1));
    child.on('close', code => resolve(code ?? -1));
  });
  const ready = new Promise((resolve,reject) => {
    const timer = setTimeout(() => { if (!settled) { settled=true; reject(Error('coding_exit_isolated_broker_timeout')); } },15_000);
    child.stdout.on('data',chunk => {
      if (settled) return;
      output += chunk.toString();
      if (output.length > 1024) { settled=true; clearTimeout(timer); reject(Error('coding_exit_isolated_broker_unconfirmed')); return; }
      if (!output.includes('\n')) return;
      try {
        const value = JSON.parse(output.slice(0,output.indexOf('\n')));
        if (!exact(value,['status']) || value.status !== 'ready') throw Error('invalid');
        settled=true; clearTimeout(timer); resolve();
      } catch { settled=true; clearTimeout(timer); reject(Error('coding_exit_isolated_broker_unconfirmed')); }
    });
    child.stderr.on('data',() => {});
    child.stdin.on('error',() => {});
    done.then(() => { if (!settled) { settled=true; clearTimeout(timer); reject(Error('coding_exit_isolated_broker_unconfirmed')); } });
  });
  child.stdin.write(JSON.stringify(configuration)+'\n');
  try { await ready; } catch (error) { child.stdin.end(); child.kill('SIGTERM'); throw error; }
  return Object.freeze({ close:async () => {
    const stopped = await createLocalDockerCommand(binary,endpoint)(['kill','--signal=TERM',id]);
    child.stdin.end();
    if (stopped.code !== 0) fail('broker_shutdown_failed');
    const timer = setTimeout(() => child.kill('SIGKILL'),10_000);
    const code = await done; clearTimeout(timer);
    if (code !== 0) fail('broker_shutdown_failed');
  } });
}

export async function snapshotTrustedBundle(directory, digests, requiredNames) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || !Array.isArray(requiredNames)
    || requiredNames.length < 1 || new Set(requiredNames).size !== requiredNames.length
    || !exact(digests, requiredNames)) fail('bundle_config_invalid');
  const root = await realpath(directory);
  if (root !== directory || !(await lstat(root)).isDirectory()) fail('bundle_untrusted');
  const output = await realpath(await mkdtemp(path.join(tmpdir(), 'coding-exit-proof-')));
  const cleanup = async () => { await chmod(output,0o700); await rm(output,{recursive:true,force:true}); };
  try {
    for (const name of requiredNames) {
      if (!/^[a-z][a-z0-9.-]*\.(mjs|cjs)$/.test(name) || !/^[a-f0-9]{64}$/.test(digests[name] ?? '')) fail('bundle_config_invalid');
      const filename = path.join(root,name);
      const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      let bytes, info;
      try { info = await handle.stat(); bytes = await handle.readFile(); } finally { await handle.close(); }
      if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 1_000_000
        || (info.mode & 0o022) !== 0 || ![0,process.getuid()].includes(info.uid)
        || createHash('sha256').update(bytes).digest('hex') !== digests[name]) fail('bundle_untrusted');
      await writeFile(path.join(output,name),bytes,{mode:0o444,flag:'wx'});
    }
    await chmod(output,0o555);
    return Object.freeze({ path:output, cleanup });
  } catch (error) { await cleanup(); throw error; }
}

export async function cleanupOwnedContainer(command, { name, id, labels }) {
  if (typeof command !== 'function' || !/^coding-exit-qa-[a-f0-9]{32}-(baseline|candidate)-[a-z-]+$/.test(name ?? '')
    || !/^[a-f0-9]{64}$/.test(id ?? '') || !uuid.test(labels?.[runLabel] ?? '')) fail('cleanup_identity_invalid');
  const inspect = () => command(['inspect','--format={{json .}}',id]);
  let item = inspectJson(await inspect());
  if (item.Id !== id || item.Name !== '/'+name || !sameLabels(item.Config?.Labels, labels)) fail('cleanup_identity_mismatch');
  if (item.State?.Running) {
    if ((await command(['stop','--time=3',id])).code !== 0) fail('cleanup_stop_failed');
    item = inspectJson(await inspect());
    if (item.Id !== id || item.Name !== '/'+name || !sameLabels(item.Config?.Labels,labels)
      || item.State?.Running !== false) fail('cleanup_identity_mismatch');
  }
  if ((await command(['rm',id])).code !== 0) fail('cleanup_remove_failed');
}

export async function cleanupOwnedVolume(command, { name, labels }) {
  if (typeof command !== 'function' || !/^coding-exit-qa-[a-f0-9]{32}-(baseline|candidate)-(pg|fleet|control)$/.test(name ?? '')
    || !uuid.test(labels?.[runLabel] ?? '')) fail('cleanup_identity_invalid');
  const item = inspectJson(await command(['volume','inspect','--format={{json .}}',name]));
  if (item.Name !== name || !sameLabels(item.Labels,labels)) fail('cleanup_identity_mismatch');
  if ((await command(['volume','rm',name])).code !== 0) fail('cleanup_remove_failed');
}

async function createOwnedVolume(command, name, labels, cleanup) {
  const before = await command(['volume','inspect','--format={{json .}}',name]);
  const message = String(before.stderr ?? '').trim();
  if (before.code !== 1 || ![
    'Error response from daemon: get '+name+': no such volume',
    'Error: No such volume: '+name,
    'Error response from daemon: No such volume: '+name,
  ].includes(message)) fail('volume_name_unavailable');
  const args = ['volume','create',...Object.entries(labels).flatMap(([key,value])=>['--label',key+'='+value]),name];
  const created = await command(args);
  if (created.code !== 0 || String(created.stdout).trim() !== name) fail('volume_create_failed');
  cleanup.push(() => cleanupOwnedVolume(command,{name,labels}));
  const info = inspectJson(await command(['volume','inspect','--format={{json .}}',name]));
  if (info.Name !== name || !sameLabels(info.Labels,labels)) fail('volume_identity_mismatch');
}

function mountArg(source, target, readOnly = false, type = 'volume') {
  if (!/^[A-Za-z0-9._/-]+$/.test(source) || !/^\/[A-Za-z0-9._/-]+$/.test(target)) fail('mount_invalid');
  return ['--mount', 'type='+type+',source='+source+',target='+target+(type === 'volume' ? ',volume-nocopy' : '')+(readOnly ? ',readonly' : '')];
}

async function createOwnedContainer(command, { name, image, labels, user, mounts, options = [], entrypoint, args = [], extraCaps = [] }, cleanup) {
  if (!/^coding-exit-qa-[a-f0-9]{32}-(baseline|candidate)-[a-z-]+$/.test(name)
    || !imageId.test(image) || !uuid.test(labels?.[runLabel] ?? '') || !/^[0-9]+:[0-9]+$/.test(user)) fail('container_identity_invalid');
  const flags = ['create','--name',name,'--network=none','--read-only','--cap-drop=ALL',
    '--security-opt=no-new-privileges','--pids-limit=128','--memory=768m','--memory-swap=768m','--cpus=1','--user',user,
    '--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    ...extraCaps.flatMap(cap => ['--cap-add',cap]),
    ...Object.entries(labels).flatMap(([key,value]) => ['--label',key+'='+value]),...options,
    ...mounts.flatMap(m => mountArg(m.source,m.target,m.readOnly,m.type)),
    ...(entrypoint ? ['--entrypoint',entrypoint] : []),image,...args];
  const created = await command(flags);
  const id = String(created.stdout ?? '').trim();
  if (created.code !== 0 || !/^[a-f0-9]{64}$/.test(id)) fail('container_create_failed');
  cleanup.push(() => cleanupOwnedContainer(command,{name,id,labels}));
  const item = inspectJson(await command(['inspect','--format={{json .}}',id]));
  verifyContainerIsolation(item,{ id,name,image,labels,user,extraCaps,mounts:mounts.map(m => ({
    Type:m.type, Destination:m.target, RW:!m.readOnly, ...(m.type === 'volume' ? {Name:m.source} : {Source:m.source}),
  })) });
  return id;
}

async function runOwnedContainer(command, spec, input, cleanup) {
  const options = spec.options ?? [];
  const id = await createOwnedContainer(command,{...spec,
    options:options.includes('--interactive') ? options : [...options,'--interactive']},cleanup);
  const result = await command(['start','--attach','--interactive',id],{ stdin:input, timeoutMs:120_000 });
  const item = inspectJson(await command(['inspect','--format={{json .}}',id]));
  if (item.Id !== id || item.State?.Running !== false || item.State?.ExitCode !== 0 || result.code !== 0) fail('container_run_failed');
  return result.stdout;
}

const bundleNames = Object.freeze([
  'coding-exit-qa-broker.mjs', 'coding-exit-qa-observer.mjs',
  'coding-exit-qa-preload.mjs', 'coding-exit-qa-scheduler.mjs',
  'coding-http.cjs', 'qa-author-contract.cjs', 'managed-coding-repositories.cjs',
]);
const dbEnv = (user = 'cecelia_qa') => ['--env','NODE_ENV=test','--env','DB_HOST=/run/qa-postgres',
  '--env','DB_NAME=coding_exit_qa','--env','DB_USER='+user,'--env','DB_PORT=5432','--env','HOME=/tmp'];
const proofMount = source => ({type:'bind',source,target:'/proof',readOnly:true});
const volumeMount = (source,target,readOnly=false) => ({type:'volume',source,target,readOnly});

function fixtureCases() {
  return ['positive','running','bad_signature','wrong_run'].map(scenario => ({
    scenario, task_id:randomUUID(), run_id:randomUUID(), repo:'perfectuser21/zenithjoy-toonflow',
    branch:'cp-isolated-qa', machine_id:'us-mac-m4', account_id:'team6',
  }));
}

function parseObserved(output, status) {
  let value;
  try { value = JSON.parse(String(output).trim()); } catch { fail('observer_output_invalid'); }
  if (!value || value.status !== status) fail('observer_output_invalid');
  return value;
}

async function runSide(command, binary, endpoint, side, images, proofDirectory, cases, cleanup) {
  const passwords = { owner:randomBytes(32).toString('hex'), scheduler:randomBytes(32).toString('hex'), observer:randomBytes(32).toString('hex') };
  await startDatabase(command,side,images,cleanup,passwords);
  const token = randomBytes(32).toString('hex'), controlToken = randomBytes(32).toString('hex');
  const common = { image:images.verifier, labels:side.labels, user:'65534:65534',
    options:[...dbEnv(),'--workdir','/app'], entrypoint:'/usr/local/bin/node' };
  const observeMounts = [proofMount(proofDirectory),volumeMount(side.pgVolume,'/run/qa-postgres',true),
    volumeMount(side.controlVolume,'/run/qa-control',true)];
  const seedOutput = await runOwnedContainer(command,{
    ...common,name:side.postgresName.replace(/-db$/,'-seed'),
    mounts:[proofMount(proofDirectory),volumeMount(side.pgVolume,'/run/qa-postgres',true)],
    args:['/proof/coding-exit-qa-observer.mjs','seed'],
  },JSON.stringify({cases,database_password:passwords.owner})+'\n',cleanup);
  if (!exact(parseObserved(seedOutput,'seeded'),['status'])) fail('observer_output_invalid');
  const broker = await createOwnedContainer(command,{...common,name:side.brokerName,
    mounts:[proofMount(proofDirectory),volumeMount(side.fleetVolume,'/run/qa-fleet'),
      volumeMount(side.controlVolume,'/run/qa-control')],
    options:[...dbEnv(),'--workdir','/app','--interactive'],
    args:['/proof/coding-exit-qa-broker.mjs']},cleanup);
  const attached = await attachBroker(binary,endpoint,broker,{
    worker_socket:'/run/qa-fleet/worker.sock', control_socket:'/run/qa-control/control.sock',
    token, control_token:controlToken, cases,
  });
  cleanup.push(() => attached.close());
  await runOwnedContainer(command,{image:side.image,labels:side.labels,user:'65534:65534',
    name:side.postgresName.replace(/-db$/,'-scheduler'),
    mounts:[proofMount(proofDirectory),volumeMount(side.pgVolume,'/run/qa-postgres',true),
      volumeMount(side.fleetVolume,'/run/qa-fleet',true)],
    options:[...dbEnv('cecelia_qa_scheduler'),'--workdir','/app','--interactive'],entrypoint:'/usr/local/bin/node',
    args:['--import','/proof/coding-exit-qa-preload.mjs','/proof/coding-exit-qa-scheduler.mjs'],
  },JSON.stringify({token,db_password:passwords.scheduler}),cleanup);
  const output = await runOwnedContainer(command,{...common,name:side.postgresName.replace(/-db$/,'-observe'),
    options:[...dbEnv('cecelia_qa_observer'),'--workdir','/app'],mounts:observeMounts,args:['/proof/coding-exit-qa-observer.mjs','observe'],
  },JSON.stringify({cases,token,control_token:controlToken,revision:side.revision,database_password:passwords.observer})+'\n',cleanup);
  const observed = parseObserved(output,'observed');
  if (!exact(observed,['status','revision','job_available','worker','cases']) || observed.revision !== side.revision
    || typeof observed.job_available !== 'boolean'
    || !exact(observed.worker,['status','exit_code','receipt_sha256'])
    || !exact(observed.cases,['positive','running','bad_signature','wrong_run'])) fail('observer_output_invalid');
  return { revision:observed.revision,job_available:observed.job_available,worker:observed.worker,...observed.cases };
}

export async function runCodingExitIsolated(request, {
  binary, endpoint, images, bundleDir, bundleDigests, verifyMigrations,
} = {}) {
  validateCodingExitRequest(request,images);
  await verifyMigrationEquivalence(request,verifyMigrations);
  const command = createLocalDockerCommand(binary,endpoint);
  const plan = buildCodingExitPlan(request,images,randomUUID());
  await verifyPinnedBrainImage(command,images.baseline,request.base);
  await verifyPinnedBrainImage(command,images.candidate,request.head);
  for (const image of [images.postgres,images.verifier]) {
    const info = inspectJson(await command(['image','inspect','--format={{json .}}',image]));
    if (info.Id !== image) fail('image_identity_mismatch');
  }
  const bundle = await snapshotTrustedBundle(bundleDir,bundleDigests,bundleNames);
  const cleanup = [bundle.cleanup], cases = fixtureCases();
  let failure;
  try {
    const base_observation = await runSide(command,binary,endpoint,plan.baseline,images,bundle.path,cases,cleanup);
    const candidate_observation = await runSide(command,binary,endpoint,plan.candidate,images,bundle.path,cases,cleanup);
    return { base_observation,candidate_observation };
  } catch (error) { failure = error; throw error; }
  finally {
    let cleanupError;
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { cleanupError ??= error; }
    }
    if (cleanupError && !failure) throw Error('coding_exit_isolated_cleanup_unconfirmed');
  }
}

async function startDatabase(command, side, images, cleanup, passwords) {
  for (const volume of [side.pgVolume,side.fleetVolume,side.controlVolume]) {
    await createOwnedVolume(command,volume,side.labels,cleanup);
  }
  for (const [role,volume,owner,mode] of [
    ['pg-init',side.pgVolume,'999:999','1777'],['fleet-init',side.fleetVolume,'65534:65534','1777'],
    ['control-init',side.controlVolume,'65534:65534','700'],
  ]) {
    await runOwnedContainer(command,{name:side.postgresName.replace(/-db$/,'-'+role),image:images.postgres,
      labels:side.labels,user:'0:0',mounts:[volumeMount(volume,'/run/qa-init')],extraCaps:['CHOWN','FOWNER'],
      options:['--tmpfs','/var/lib/postgresql/data:rw,nosuid,nodev,size=16m,mode=0700'],
      entrypoint:'/bin/sh',args:['-c','chown '+owner+' /run/qa-init && chmod '+mode+' /run/qa-init']},'',cleanup);
  }
  const secretDir = await realpath(await mkdtemp(path.join(tmpdir(),'coding-exit-pg-secret-')));
  cleanup.push(async () => { await chmod(secretDir,0o700); await rm(secretDir,{recursive:true,force:true}); });
  await writeFile(path.join(secretDir,'password'),passwords.owner,{mode:0o444,flag:'wx'});
  await chmod(secretDir,0o555);
  const postgres = await createOwnedContainer(command,{name:side.postgresName,image:images.postgres,labels:side.labels,
    user:'999:999',mounts:[volumeMount(side.pgVolume,'/run/qa-postgres'),{type:'bind',source:secretDir,target:'/run/qa-owner',readOnly:true}],
    options:['--tmpfs','/var/lib/postgresql/data:rw,nosuid,nodev,size=1g,uid=999,gid=999,mode=0700',
      '--tmpfs','/var/run/postgresql:rw,nosuid,nodev,size=16m,uid=999,gid=999,mode=0775',
      '--env','POSTGRES_USER=cecelia_qa','--env','POSTGRES_DB=coding_exit_qa',
      '--env','POSTGRES_PASSWORD_FILE=/run/qa-owner/password','--env','POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256'],
    args:['postgres','-c','unix_socket_directories=/var/run/postgresql,/run/qa-postgres','-c','listen_addresses=']},cleanup);
  if ((await command(['start',postgres])).code !== 0) fail('postgres_start_failed');
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await command(['exec',postgres,'pg_isready','-h','/run/qa-postgres','-U','cecelia_qa','-d','coding_exit_qa']);
    if (result.code === 0) { ready=true; break; }
    await new Promise(resolve => setTimeout(resolve,500));
  }
  if (!ready) fail('postgres_not_ready');
  await runOwnedContainer(command,{name:side.postgresName.replace(/-db$/,'-migrate'),image:migrationImageForSide(side,images),labels:side.labels,
    user:'65534:65534',mounts:[volumeMount(side.pgVolume,'/run/qa-postgres',true)],
    options:[...dbEnv(),'--workdir','/app'],entrypoint:'/usr/local/bin/node',
    args:['--input-type=module','-e',"let s=''; for await (const c of process.stdin) s+=c; process.env.DB_PASSWORD=s.trim(); await (await import('./src/migrate.js')).runMigrations();"]},passwords.owner+'\n',cleanup);
  const sql = `CREATE ROLE cecelia_qa_scheduler LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${passwords.scheduler}';
CREATE ROLE cecelia_qa_observer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${passwords.observer}';
GRANT USAGE ON SCHEMA public TO cecelia_qa_scheduler,cecelia_qa_observer;
GRANT SELECT ON tasks,task_runs,task_events,working_memory TO cecelia_qa_scheduler,cecelia_qa_observer;
GRANT SELECT ON execution_nodes,execution_node_versions,execution_grants,system_registry,headed_task_takeovers,phone_dispatches TO cecelia_qa_scheduler;
GRANT UPDATE (status,ended_at,result,error_message,updated_at) ON task_runs TO cecelia_qa_scheduler;
GRANT UPDATE (status,error_message,completed_at,result,updated_at,claimed_by,claimed_at) ON tasks TO cecelia_qa_scheduler;
GRANT INSERT ON task_events,projection_outbox TO cecelia_qa_scheduler;
GRANT INSERT (event_type,source,payload) ON cecelia_events TO cecelia_qa_scheduler;
GRANT USAGE ON SEQUENCE cecelia_events_id_seq TO cecelia_qa_scheduler;
GRANT INSERT (run_id,workflow_id,trigger_kind,trigger_ref,schedule_entry_id,executor_kind,executor_id,started_at,ended_at,outcome,error,detail,header_source) ON runs TO cecelia_qa_scheduler;
GRANT SELECT (id,workflow_id,kind,label,active) ON ops_schedule_entries TO cecelia_qa_scheduler;
GRANT USAGE ON SEQUENCE task_events_id_seq TO cecelia_qa_scheduler;
GRANT SELECT (idempotency_key,payload) ON projection_outbox TO cecelia_qa_scheduler;
GRANT UPDATE (payload,status,available_at,updated_at) ON projection_outbox TO cecelia_qa_scheduler;
GRANT INSERT,UPDATE ON working_memory TO cecelia_qa_scheduler;`;
  const roles = await command(['exec','-i',postgres,'/bin/sh','-c',"PGPASSWORD=$(cat /run/qa-owner/password) psql -X -v ON_ERROR_STOP=1 -h /run/qa-postgres -U cecelia_qa -d coding_exit_qa"],{stdin:sql});
  if (roles.code !== 0) fail('roles_setup_failed');
  for (const [user,password,shouldSucceed] of [
    ['cecelia_qa_scheduler',passwords.scheduler,true],['cecelia_qa_observer',passwords.observer,true],
    ['cecelia_qa',passwords.scheduler,false],['cecelia_qa_observer',passwords.scheduler,false],
  ]) {
    const result = await command(['exec','-i',postgres,'/bin/sh','-c',
      'IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -X -w -q -h /run/qa-postgres -U '+user+' -d coding_exit_qa -c "SELECT current_user"'],
    {stdin:password+'\n'});
    if ((result.code === 0) !== shouldSucceed) fail('database_auth_unconfirmed');
  }
  const privileges = await command(['exec','-i',postgres,'/bin/sh','-c',
    "PGPASSWORD=$(cat /run/qa-owner/password) psql -X -w -q -t -A -h /run/qa-postgres -U cecelia_qa -d coding_exit_qa"],
  {stdin:`SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('cecelia_qa_scheduler','cecelia_qa_observer') AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    AND NOT has_table_privilege('cecelia_qa_observer','tasks','UPDATE')
    AND NOT has_table_privilege('cecelia_qa_observer','task_runs','UPDATE')
    AND NOT has_table_privilege('cecelia_qa_observer','working_memory','UPDATE')
    AND NOT has_column_privilege('cecelia_qa_scheduler','task_runs','context','UPDATE');`});
  if (privileges.code !== 0 || privileges.stdout.trim() !== 't') fail('database_privileges_unconfirmed');
}
