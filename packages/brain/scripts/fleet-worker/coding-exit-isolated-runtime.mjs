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
const dbEnv = ['--env','NODE_ENV=test','--env','DB_HOST=/run/qa-postgres',
  '--env','DB_NAME=coding_exit_qa','--env','DB_USER=cecelia_qa','--env','DB_PORT=5432','--env','HOME=/tmp'];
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
  await startDatabase(command,side,images,cleanup);
  const token = randomBytes(32).toString('hex'), controlToken = randomBytes(32).toString('hex');
  const common = { image:images.verifier, labels:side.labels, user:'65534:65534',
    options:[...dbEnv,'--workdir','/app'], entrypoint:'/usr/local/bin/node' };
  const observeMounts = [proofMount(proofDirectory),volumeMount(side.pgVolume,'/run/qa-postgres',true),
    volumeMount(side.controlVolume,'/run/qa-control',true)];
  const seedOutput = await runOwnedContainer(command,{
    ...common,name:side.postgresName.replace(/-db$/,'-seed'),
    mounts:[proofMount(proofDirectory),volumeMount(side.pgVolume,'/run/qa-postgres',true)],
    args:['/proof/coding-exit-qa-observer.mjs','seed'],
  },JSON.stringify({cases})+'\n',cleanup);
  if (!exact(parseObserved(seedOutput,'seeded'),['status'])) fail('observer_output_invalid');
  const broker = await createOwnedContainer(command,{...common,name:side.brokerName,
    mounts:[proofMount(proofDirectory),volumeMount(side.fleetVolume,'/run/qa-fleet'),
      volumeMount(side.controlVolume,'/run/qa-control')],
    options:[...dbEnv,'--workdir','/app','--interactive'],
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
    options:[...dbEnv,'--workdir','/app','--interactive'],entrypoint:'/usr/local/bin/node',
    args:['--import','/proof/coding-exit-qa-preload.mjs','/proof/coding-exit-qa-scheduler.mjs'],
  },JSON.stringify({token})+'\n',cleanup);
  const output = await runOwnedContainer(command,{...common,name:side.postgresName.replace(/-db$/,'-observe'),
    mounts:observeMounts,args:['/proof/coding-exit-qa-observer.mjs','observe'],
  },JSON.stringify({cases,token,control_token:controlToken,revision:side.revision})+'\n',cleanup);
  const observed = parseObserved(output,'observed');
  if (!exact(observed,['status','revision','job_available','worker','cases']) || observed.revision !== side.revision
    || typeof observed.job_available !== 'boolean'
    || !exact(observed.worker,['status','exit_code','receipt_sha256'])
    || !exact(observed.cases,['positive','running','bad_signature','wrong_run'])) fail('observer_output_invalid');
  return { revision:observed.revision,job_available:observed.job_available,worker:observed.worker,...observed.cases };
}

export async function runCodingExitIsolated(request, {
  binary, endpoint, images, bundleDir, bundleDigests,
} = {}) {
  validateCodingExitRequest(request,images);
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

async function startDatabase(command, side, images, cleanup) {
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
  const postgres = await createOwnedContainer(command,{name:side.postgresName,image:images.postgres,labels:side.labels,
    user:'999:999',mounts:[volumeMount(side.pgVolume,'/run/qa-postgres')],
    options:['--tmpfs','/var/lib/postgresql/data:rw,nosuid,nodev,size=1g,uid=999,gid=999,mode=0700',
      '--tmpfs','/var/run/postgresql:rw,nosuid,nodev,size=16m,uid=999,gid=999,mode=0775',
      '--env','POSTGRES_USER=cecelia_qa','--env','POSTGRES_DB=coding_exit_qa','--env','POSTGRES_HOST_AUTH_METHOD=trust'],
    args:['postgres','-c','unix_socket_directories=/var/run/postgresql,/run/qa-postgres','-c','listen_addresses=']},cleanup);
  if ((await command(['start',postgres])).code !== 0) fail('postgres_start_failed');
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await command(['exec',postgres,'pg_isready','-h','/run/qa-postgres','-U','cecelia_qa','-d','coding_exit_qa']);
    if (result.code === 0) { ready=true; break; }
    await new Promise(resolve => setTimeout(resolve,500));
  }
  if (!ready) fail('postgres_not_ready');
  await runOwnedContainer(command,{name:side.postgresName.replace(/-db$/,'-migrate'),image:side.image,labels:side.labels,
    user:'65534:65534',mounts:[volumeMount(side.pgVolume,'/run/qa-postgres',true)],
    options:[...dbEnv,'--workdir','/app'],entrypoint:'/usr/local/bin/node',args:['src/migrate.js']},'',cleanup);
}
