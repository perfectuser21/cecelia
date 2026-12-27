#!/usr/bin/env node
'use strict';
const {projectGpuObservation}=require('./gpu-observation.cjs');

const { Buffer } = require('node:buffer');
const { createHmac, createHash, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const process = require('node:process');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const execFileAsync=promisify(execFile);
async function defaultRunCommand(command,args,options){const {stdout=''}=await execFileAsync(command,args,{cwd:options?.cwd,encoding:'utf8',maxBuffer:1024*1024});return {stdout:String(stdout).trim()};}
const {
  createAttemptRunner,
  createDockerAdapter,
  createFileAttemptStateStore,
} = require('./attempt-runner.cjs');
const { createAttemptResourceManager } = require('./attempt-resources.cjs');
const { createBaselineProbe } = require('./baseline-probe.cjs');
const { runtimeConfigDigest } = require('./runtime-config.cjs');
const { createLocalResourceAdmission,createLocalLaunchAdmission,wrapLaunchRunner } = require('./local-resource-admission.cjs');
const {
  createCredentialEnvelopeConsumer,
} = require('./credential-envelope.cjs');
const {
  createGitHubCredentialEnvelopeConsumer,
} = require('./github-credential-envelope.cjs');
const { probeFleetWorkerHealth, probeScriptPressure, projectLinuxObservation } = require('./node-probe.cjs');
const { createWorkspaceManager,createFleetRepoAllowlist } = require('./workspace-manager.cjs');
const { createOrchestratorRunner, probeCredentialHome } = require('./orchestrator-runner.cjs');

const {createStreamHub}=require('./app-server-stream-hub.cjs');
const {createAppServerRunner}=require('./app-server-runner.cjs');
const {createAppServerDocker}=require('./app-server-docker.cjs');
const {loadAppServerProfiles}=require('./app-server-profile.cjs');
const { createScriptRunner, loadProtectedScriptProfiles } = require('./script-runner.cjs');
const { createScriptDockerAdapter } = require('./script-docker.cjs');
const { handleCodingRequest, PRIMARY_CODING_WORKER } = require('./coding-http.cjs');
const { createManagedInvestigationRunner, serveManagedInvestigation } = require('./managed-investigation.cjs');
const { createCodingRunner, loadCodingLauncher } = require('./coding-runner.cjs');

const MAX_STRING_LENGTH = 1_024;
const MAX_RESPONSE_BYTES = 65_536;
const DEFAULT_MAX_REQUEST_BYTES = 1_048_576;
const DEFAULT_HEALTH_CACHE_TTL_MS = 30_000;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5_231;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ATTEMPT_ACTION_PATH = /^\/harness\/attempts\/([a-f0-9-]+)\/(inspect|start|cancel|terminal)$/;
const ATTEMPT_ABSENCE_PATH = /^\/harness\/attempts\/([a-f0-9-]+)\/absence-proof$/;
const ORCHESTRATOR_ACTION_PATH = /^\/harness\/orchestrators\/([a-f0-9-]+)\/(start|inspect|terminal)$/;
// orchestrator 5xx 默认脱敏为通用码；以下稳定码不含内部细节，原样回给 Brain 以便写进 failure_reason。
const ORCHESTRATOR_PASSTHROUGH_5XX = new Set([
  'orchestrator_credential_home_unavailable',
  'orchestrator_runner_root_unavailable',
]);
// safeString 会把含 credential/account 的串整体换成 redacted；这些是不含内部细节的稳定码，日志须原样可见。
const STABLE_LOG_CODES = new Set([
  ...ORCHESTRATOR_PASSTHROUGH_5XX,
  'orbstack_home_invalid',
  'credential_home_no_accounts',
]);
const UNTRUSTED_WORKSPACE_FIELDS = new Set([
  'cwd',
  'worktree_path',
  'workspace_path',
]);
const CANONICAL_MACHINE_IDS = new Set([
  'us-mac-m4',
  'xian-mac-m4',
  'xian-mac-m1',
]);
const RUNNER_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const POSTGRES_IMAGE = 'pgvector/pgvector:pg15@sha256:a20a57d7aa5217a6af0a391ccf69f4a8512406d6c14be08132f801468cc3cc62';

function logCode(value, fallback) {
  return STABLE_LOG_CODES.has(value) ? value : safeString(value, fallback);
}

function safeString(value, fallback = 'unavailable') {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  let output = value.slice(0, MAX_STRING_LENGTH);
  if (/account|allowlist|authori[sz]ation|auth|token|prompt|credential/i.test(output)) {
    output = 'redacted';
  }
  output = output.replace(
    /\/(?:Users|private|tmp|var\/folders)\/[^\s"',}]*/g,
    '[redacted-path]',
  );
  return output || fallback;
}

function safeBoolean(value) {
  return value === true;
}

function safeNumber(value, fallback = 0, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isFinite(value) && value >= 0
    ? Math.min(value, maximum)
    : fallback;
}

function projectHealth(report) {
  const source = report && typeof report === 'object' && !Array.isArray(report)
    ? report
    : {};
  return {
    ...(source.gpu ? {gpu: {schema_version: 'fleet-gpu-observation/v1', scope: 'host', ...projectGpuObservation(source.gpu)}} : {}),
    ...(source.linux_observation ? { linux_observation: projectLinuxObservation(source.linux_observation) } : {}),
    schema_version: safeString(source.schema_version, 'fleet-node-health/v1'),
    machine_id: safeString(source.machine_id, 'unconfigured'),
    observed_at: safeString(source.observed_at, '1970-01-01T00:00:00.000Z'),
    worker: {
      protocol_version: safeString(source.worker?.protocol_version),
      contract_version: safeString(source.worker?.contract_version),
      version: safeString(source.worker?.version),
    },
    runner: {
      version: safeString(source.runner?.version),
      image_digest: safeString(source.runner?.image_digest, 'unconfigured'),
    },
    os: {
      version: safeString(source.os?.version),
    },
    orbstack: {
      version: safeString(source.orbstack?.version),
    },
    docker: {
      available: safeBoolean(source.docker?.available),
      observed_at: safeString(
        source.docker?.observed_at,
        '1970-01-01T00:00:00.000Z',
      ),
    },
    resources: {
      cpu_cores: safeNumber(source.resources?.cpu_cores),
      memory_bytes: safeNumber(source.resources?.memory_bytes),
      disk_free_bytes: safeNumber(source.resources?.disk_free_bytes),
      disk_used_percent: safeNumber(source.resources?.disk_used_percent, 100, 100),
      cpu_pressure_percent: safeNumber(
        source.resources?.cpu_pressure_percent,
        100,
        100,
      ),
      memory_pressure_percent: safeNumber(
        source.resources?.memory_pressure_percent,
        100,
        100,
      ),
    },
    git: {
      available: safeBoolean(source.git?.available),
      version: safeString(source.git?.version),
    },
    node: {
      available: safeBoolean(source.node?.available),
      version: safeString(source.node?.version),
    },
    codex: {
      available: safeBoolean(source.codex?.available),
      version: safeString(source.codex?.version),
    },
    tailscale: {
      connected: safeBoolean(source.tailscale?.connected),
    },
    callback: {
      reachable: safeBoolean(source.callback?.reachable),
    },
    time_sync: {
      synchronized: safeBoolean(source.time_sync?.synchronized),
    },
    power: {
      sleep_disabled: safeBoolean(source.power?.sleep_disabled),
      auto_power_on: safeBoolean(source.power?.auto_power_on),
    },
    launchd: {
      loaded: safeBoolean(source.launchd?.loaded),
      domain: safeString(source.launchd?.domain, 'system'),
      kind: safeString(source.launchd?.kind, 'LaunchDaemon'),
    },
    worktree: {
      root_ready: safeBoolean(source.worktree?.root_ready),
    },
    container: {
      probe_succeeded: safeBoolean(source.container?.probe_succeeded),
    },
    runtime_resources: {
      postgres: {
        available: safeBoolean(source.runtime_resources?.postgres?.available),
        image_digest: safeString(
          source.runtime_resources?.postgres?.image_digest,
          'unconfigured',
        ),
      },
    },
    drain: {
      active: source.drain?.active !== false,
    },
  };
}

function serializeBounded(value) {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body, 'utf8') <= MAX_RESPONSE_BYTES) return body;
  return '{"error":"health_response_too_large"}';
}

function writeJson(response, statusCode, value) {
  const body = serializeBounded(value);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  response.end(body);
}

function validAttemptRunner(value) {
  return ['prepare', 'start', 'inspect', 'cancel', 'terminal', 'reconcile']
    .every((method) => typeof value?.[method] === 'function');
}

function validOrchestratorRunner(value) {
  return ['prepare', 'start', 'inspect', 'terminal']
    .every((method) => typeof value?.[method] === 'function');
}

function validBearer(request, token) {
  if (typeof token !== 'string' || token.length < 32) return false;
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const actual = Buffer.from(String(request.headers?.authorization ?? ''), 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function createAttemptAbsenceProbe({roots,runCommand=defaultRunCommand}){
  return async({attemptId})=>{
    const rows=output=>String(output??'').split('\n').filter(Boolean);
    const strictExists=target=>{try{fs.lstatSync(target);return true;}catch(error){if(error?.code==='ENOENT')return false;throw error;}};
    const strictList=target=>{try{return fs.readdirSync(target);}catch(error){if(error?.code==='ENOENT')return [];throw error;}};
    const dockerRows=async(kind,filter)=>rows((await runCommand('docker',[kind,'ls',...(kind==='container'?['-a']:[]),'--filter',filter,'--format',kind==='container'?'{{.ID}}|{{.Names}}':'{{.ID}}|{{.Name}}'],undefined)).stdout);
    const short=attemptId.replaceAll('-','').slice(0,8),runner=`cecelia-fleet-${attemptId}`,legacyRunner=`cecelia-harness-${short}`,postgres=`cecelia-pg-${attemptId}`,network=`cecelia-attempt-${attemptId}`;
    const labeledContainers=await dockerRows('container',`label=cecelia.fleet.attempt_id=${attemptId}`);
    const namedContainers=await dockerRows('container','name=cecelia-');
    const labeledNetworks=await dockerRows('network',`label=cecelia.fleet.attempt_id=${attemptId}`);
    const namedNetworks=await dockerRows('network','name=cecelia-attempt-');
    const relevantContainers=[...new Set([...labeledContainers,...namedContainers.filter(x=>x.includes(attemptId)||x.includes(runner)||x.includes(legacyRunner))])];
    const relevantNetworks=[...new Set([...labeledNetworks,...namedNetworks.filter(x=>x.includes(attemptId)||x.includes(network))])];
    const quarantineTargets=strictList(roots.quarantine).filter(name=>name.startsWith(`${attemptId}-`)&&(name.endsWith('.git-admin')||name.endsWith('.json')||!name.includes('.'))).map(name=>path.join(roots.quarantine,name));
    const credentialTargets=[];
    for(const name of strictList(roots.credentials).filter(name=>name.endsWith('.json'))){const target=path.join(roots.credentials,name),metadata=JSON.parse(fs.readFileSync(target,'utf8'));if(metadata?.attempt_id===attemptId)credentialTargets.push(target);}
    const pathChecks={attempt_state:[path.join(roots.state,`${attemptId}.json`)],runtime_directory:[path.join(roots.runtime,attemptId)],workspace:[path.join(roots.worktrees,attemptId)],workspace_admin:[path.join(roots.worktrees,'.admin',`${attemptId}.git`)],workspace_ownership:[path.join(roots.worktrees,'.ownership',`${attemptId}.json`)]};
    const checks=Object.entries(pathChecks).map(([kind,targets])=>({kind,status:targets.some(strictExists)?'present':'missing',targets}));
    checks.push({kind:'quarantine',status:quarantineTargets.length?'present':'missing',targets:quarantineTargets.length?quarantineTargets:[path.join(roots.quarantine,`${attemptId}-*`)]});
    checks.push({kind:'credential_consumption',status:credentialTargets.length?'present':'missing',targets:credentialTargets.length?credentialTargets:[path.join(roots.credentials,'*.json')]});
    checks.push({kind:'runner_container',status:relevantContainers.some(x=>x.includes(runner))?'present':'missing',targets:[runner]});
    checks.push({kind:'legacy_runner_container',status:relevantContainers.some(x=>x.includes(legacyRunner))?'present':'missing',targets:[legacyRunner]});
    checks.push({kind:'postgres_container',status:relevantContainers.some(x=>x.includes(postgres))?'present':'missing',targets:[postgres]});
    checks.push({kind:'postgres_network',status:relevantNetworks.some(x=>x.includes(network))?'present':'missing',targets:[network]});
    const present=checks.filter(x=>x.status==='present').flatMap(x=>x.targets);
    return {checks,discovered_targets:[...new Set([...relevantContainers,...relevantNetworks,...present])]};
  };
}

function signAttestation(secret, attemptId, machineId, jobId) {
  return createHmac('sha256', secret)
    .update(`${attemptId}\n${machineId}\n${jobId}`, 'utf8')
    .digest('hex');
}

function acceptedReceipt(receipt, secret) {
  const attemptId = receipt?.attempt_id;
  const machineId = receipt?.actual_machine_id;
  const jobId = receipt?.remote_job_id ?? receipt?.container_id;
  if (
    typeof attemptId !== 'string'
    || typeof machineId !== 'string'
    || typeof jobId !== 'string'
    || jobId.length === 0
  ) {
    throw new Error('attempt_launch_receipt_invalid');
  }
  return Object.freeze({
    status: 'accepted',
    job_id: jobId,
    actual_machine_id: machineId,
    attestation: signAttestation(secret, attemptId, machineId, jobId),
  });
}

function startReceipt(receipt) {
  const attemptId = receipt?.attempt_id;
  const status = receipt?.status;
  const terminalStatus = receipt?.terminal_status;
  if (
    typeof attemptId !== 'string'
    || !['starting', 'running', 'terminal'].includes(status)
    || (
      status === 'terminal'
      && ![
        'cleaned',
        'missing',
        'exited',
        'dead',
        'removed',
        'quarantined',
        'credential_delivery_unconfirmed',
      ].includes(terminalStatus)
    )
  ) {
    throw new Error('attempt_start_receipt_invalid');
  }
  return Object.freeze({
    status,
    attempt_id: attemptId,
    ...(status === 'terminal' ? { terminal_status: terminalStatus } : {}),
    ...(receipt.deduped === true ? { deduped: true } : {}),
  });
}

function terminalReceipt(receipt, secret, configuredMachineId) {
  const attemptId = receipt?.attempt_id;
  const status = receipt?.status;
  const machineId = safeString(configuredMachineId, 'us-mac-m4');
  if (
    typeof attemptId !== 'string'
    || !['cleaned', 'already_clean', 'quarantined'].includes(status)
    || typeof machineId !== 'string'
    || machineId.length === 0
  ) {
    throw new Error('attempt_terminal_receipt_invalid');
  }
  return Object.freeze({
    status,
    attempt_id: attemptId,
    actual_machine_id: machineId,
    attestation: signAttestation(
      secret,
      attemptId,
      machineId,
      `resource-cleanup:${status}`,
    ),
  });
}

function protectedTokenFromFile(tokenFile) {
  if (typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile)) {
    throw new Error('fleet_worker_token_file_required');
  }
  let stat;
  try {
    stat = fs.lstatSync(tokenFile);
  } catch {
    throw new Error('fleet_worker_token_file_unreadable');
  }
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error('fleet_worker_token_file_permissions');
  }
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (token.length < 32 || /[\r\n]/.test(token)) {
    throw new Error('fleet_worker_token_invalid');
  }
  return token;
}

function mountAccessPrincipal(orbstackHome) {
  if (orbstackHome === undefined) return undefined;
  const match = /^\/Users\/([A-Za-z_][A-Za-z0-9._-]{0,63})$/.exec(
    orbstackHome,
  );
  if (!match) {
    throw new Error('fleet_worker_orbstack_home_invalid');
  }
  return match[1];
}

function prepareMountRoot(sharedTmp) {
  if (
    typeof sharedTmp !== 'string'
    || !path.isAbsolute(sharedTmp)
    || sharedTmp === path.parse(sharedTmp).root
  ) {
    throw new Error('fleet_worker_shared_tmp_invalid');
  }
  let sharedStat;
  try {
    sharedStat = fs.lstatSync(sharedTmp);
  } catch {
    throw new Error('fleet_worker_shared_tmp_unavailable');
  }
  if (!sharedStat.isDirectory() || sharedStat.isSymbolicLink()) {
    throw new Error('fleet_worker_shared_tmp_invalid');
  }
  const mountRoot = path.join(path.resolve(sharedTmp), 'fleet-mounts');
  const worktrees = path.join(mountRoot, 'worktrees');
  const runtime = path.join(mountRoot, 'runtime');
  for (const directory of [mountRoot, worktrees, runtime]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o755 });
    fs.chmodSync(directory, 0o755);
  }
  const adminRoot = path.join(worktrees, '.admin');
  fs.mkdirSync(adminRoot, { recursive: true, mode: 0o711 });
  fs.chmodSync(adminRoot, 0o711);
  return Object.freeze({ worktrees, runtime });
}

// Common runtime follows the existing orchestrator's fixed deployed checkout.
// A repository launch uses the same literal modules; installed Workers need no new local bundle.
function loadWorkflowModules(root) {
  if(root===path.resolve(__dirname,'../../../..'))return {
    ...require('./workflow-runner.cjs'),...require('./workflow-profile.cjs'),
  };
  return {
    ...require(path.join(root,'packages/brain/scripts/fleet-worker/workflow-runner.cjs')),
    ...require(path.join(root,'packages/brain/scripts/fleet-worker/workflow-profile.cjs')),
  };
}

function createFleetWorkerRuntime({
  env = {},
  runCommand,
  probeCredentialHome: probeCredentialHomeFn = probeCredentialHome,
} = {}) {
  if(env.CECELIA_FLEET_WORKER_SURFACE==='workflow')return require('./workflow-only-runtime.cjs').createWorkflowOnlyRuntime({env,runCommand,protectedTokenFromFile,loadWorkflowModules});
  const launchAdmission=createLocalLaunchAdmission({markerPath:env.CECELIA_DRAIN_MARKER??'/var/run/cecelia/fleet-worker.drain'});
  const assertCanLaunch=launchAdmission.assertCanLaunch;
  const workerId = env.CECELIA_MACHINE_ID;
  if (!CANONICAL_MACHINE_IDS.has(workerId)) {
    throw new Error('fleet_worker_machine_id_invalid');
  }
  const digest = env.CECELIA_RUNNER_DIGEST;
  if (!RUNNER_DIGEST_PATTERN.test(digest ?? '')) {
    throw new Error('fleet_worker_runner_digest_invalid');
  }
  const dataRoot = path.resolve(
    env.CECELIA_FLEET_DATA_ROOT ?? '/var/lib/cecelia/fleet-worker',
  );
  if (!path.isAbsolute(dataRoot) || dataRoot === path.parse(dataRoot).root) {
    throw new Error('fleet_worker_data_root_invalid');
  }
  const attemptToken = protectedTokenFromFile(
    env.CECELIA_FLEET_WORKER_TOKEN_FILE,
  );
  const accessPrincipal = mountAccessPrincipal(env.CECELIA_ORBSTACK_HOME);
  const mountRoots = accessPrincipal === undefined
    ? Object.freeze({
        worktrees: path.join(dataRoot, 'worktrees'),
        runtime: path.join(dataRoot, 'runtime'),
      })
    : prepareMountRoot(env.TMPDIR);
  const roots = Object.freeze({
    mirrors: path.join(dataRoot, 'mirrors'),
    worktrees: mountRoots.worktrees,
    quarantine: path.join(dataRoot, 'quarantine'),
    state: path.join(dataRoot, 'state'),
    runtime: mountRoots.runtime,
    credentials: path.join(dataRoot, 'credential-consumption'),
  });
  const healthDiskPaths = Object.freeze([
    dataRoot, path.dirname(roots.worktrees), path.dirname(roots.runtime),
  ]);
  const workspaceManager = createWorkspaceManager({
    mirrorRoot: roots.mirrors,
    worktreeRoot: roots.worktrees,
    quarantineRoot: roots.quarantine,
    repoAllowlist: createFleetRepoAllowlist(env),
    ...(runCommand ? { runCommand } : {}),
  });
  const docker = createDockerAdapter({
    workerId,
    assertCanLaunch,
    runtimeRoot: roots.runtime,
    ...(accessPrincipal === undefined
      ? {}
      : {
          mountAccessPrincipal: accessPrincipal,
          cleanupAccessPrincipal: '_cecelia',
        }),
    ...(runCommand ? { runCommand } : {}),
  });
  const stateStore = createFileAttemptStateStore({ stateRoot: roots.state });
  const credentialConsumer = createCredentialEnvelopeConsumer({
    consumptionRoot: roots.credentials,
  });
  const githubCredentialConsumer = createGitHubCredentialEnvelopeConsumer({
    consumptionRoot: roots.credentials,
  });
  const runnerImageDigest = env.CECELIA_RUNNER_IMAGE
    ?? digest;
  const postgresImageDigest = env.CECELIA_POSTGRES_IMAGE ?? POSTGRES_IMAGE;
  const resourceManager = createAttemptResourceManager({
    workerId,
    assertCanLaunch,
    postgresImageDigest,
    ...(runCommand ? { runCommand } : {}),
  });
  const attemptRunner = wrapLaunchRunner(createAttemptRunner({
    assertCanLaunch,
    workspaceManager,
    docker,
    stateStore,
    workerId,
    runnerImageDigest,
    credentialConsumer,
    githubCredentialConsumer,
    resourceManager,
    assertLocalResources: createLocalResourceAdmission({
      workerId, diskPaths: healthDiskPaths,
      ...(runCommand ? { runCommand } : {}),
    }),
    // claude 单链凭据（attempt d80312c0 案卷）：宿主账号目录根 = OrbStack 属主
    // home（installer 渲染进 plist）。仅 us-mac-m4 有 claude 账号目录；其余机器
    // claude attempt 会在 prepare 时 loud-fail attempt_claude_home_unavailable。
    claudeAccountsRoot: env.CECELIA_ORBSTACK_HOME ?? null,
  }),launchAdmission);
  const orchestratorRunner = wrapLaunchRunner(createOrchestratorRunner({
    assertCanLaunch,
    workspaceManager,
    dataRoot: roots.state,
    hostname: workerId,
    maxConcurrent: Number(env.CECELIA_ORCHESTRATOR_MAX_CONCURRENT ?? 2),
    env,
  }),launchAdmission);
  // 启动时探测一次凭据根，只告警不阻断：attempt 面不依赖它，orchestrator start 时还会再探测并 fail-loud。
  try {
    probeCredentialHomeFn(env.CECELIA_ORBSTACK_HOME);
  } catch (error) {
    console.warn(`[fleet-worker] credential_home_probe_failed: ${logCode(error?.message, 'unknown')}`);
  }
  const scriptProfiles=loadProtectedScriptProfiles(env.CECELIA_SCRIPT_PROFILES_FILE);
  const appServerProfiles=loadAppServerProfiles(env.CECELIA_APP_SERVER_PROFILES_FILE);
  const workflowRoot=env.CECELIA_ORCHESTRATOR_RUNNER_ROOT??(fs.existsSync(path.resolve(__dirname,'../../src/orchestrator/activity-runtime.js'))
    ?path.resolve(__dirname,'../../../..'):'/private/var/lib/cecelia/runner-checkout');
  let workflowProfiles={},workflowRunner=null;
  if(env.CECELIA_WORKFLOW_PROFILES_FILE){
  const {loadWorkflowProfiles,createWorkflowRunner}=loadWorkflowModules(workflowRoot);
  workflowProfiles=loadWorkflowProfiles(env.CECELIA_WORKFLOW_PROFILES_FILE);
  workflowRunner=Object.keys(workflowProfiles).length?wrapLaunchRunner(createWorkflowRunner({
    stateRoot:path.join(dataRoot,'workflows'),machineId:workerId,profiles:workflowProfiles,assertCanLaunch,
    assertLocalResources:createLocalResourceAdmission({workerId,diskPaths:healthDiskPaths,...(runCommand?{runCommand}:{})}),
    brainUrl:env.CECELIA_WORKFLOW_BRAIN_URL,
    headers:env.CECELIA_WORKFLOW_BRAIN_TOKEN_FILE?{authorization:`Bearer ${protectedTokenFromFile(env.CECELIA_WORKFLOW_BRAIN_TOKEN_FILE)}`}:{},
  }),launchAdmission):null;
  }
  let codingLauncher = null;
  if (workerId === PRIMARY_CODING_WORKER) {
    try {
      codingLauncher = loadCodingLauncher(
        env.CECELIA_CODING_LAUNCHER_PROFILE ?? '/usr/local/etc/cecelia/coding-launcher.json',
      );
    } catch {
      console.warn('[fleet-worker] coding_launcher_config_invalid');
    }
  }
  const codingRunner = codingLauncher
    ? wrapLaunchRunner(createCodingRunner({
      ...codingLauncher, stateRoot: path.join(dataRoot, 'coding-runs'), assertCanLaunch,
    }), launchAdmission)
    : null;
  const config={workerId,runnerImageDigest,postgresImageDigest,roots,healthDiskPaths,
    repoRoot:env.CECELIA_REPO_ROOT??'/var/lib/cecelia/repository',repoAllowlist:createFleetRepoAllowlist(env),
    orchestratorMaxConcurrent:Number(env.CECELIA_ORCHESTRATOR_MAX_CONCURRENT??2),
    markerPath:env.CECELIA_DRAIN_MARKER??'/var/run/cecelia/fleet-worker.drain',
    orbstackHome:env.CECELIA_ORBSTACK_HOME??null,scriptProfiles,appServerProfiles,workflowProfiles,workflowRoot,...(codingLauncher?{codingLauncher}:{})};
  const baselineProbe=createBaselineProbe({root:path.join(dataRoot,'baseline-maintenance'),gate:launchAdmission,machineId:workerId,repoRoot:env.CECELIA_REPO_ROOT??'/var/lib/cecelia/repository',workspaceBase:roots.runtime,getConfigDigest:()=>runtimeConfigDigest(config),...(runCommand?{runCommand}:{}),assertLocalResources:createLocalResourceAdmission({workerId,diskPaths:healthDiskPaths,...(runCommand?{runCommand}:{})})});
  return Object.freeze({
    studioRoots: {dataRoot, worktrees: roots.worktrees, runtime: roots.runtime},
    baselineProbe,
    attemptAbsenceProbe:createAttemptAbsenceProbe({roots,...(runCommand?{runCommand}:{})}),
    codingRunner,
    investigationRunner: workerId === PRIMARY_CODING_WORKER ? createManagedInvestigationRunner({
      admission: launchAdmission,
      assertLocalResources: createLocalResourceAdmission({workerId,diskPaths:healthDiskPaths,...(runCommand?{runCommand}:{})}),
      resolveRelease: (sha, start, runId) => {
        const releases = require('./managed-investigation-release.cjs');
        return releases.resolveManagedInvestigationRun(sha,start,runId);
      },
      maintenance: () => require('./managed-investigation-release.cjs').managedInvestigationMaintenance(),
    }) : null,
    workflowRunner,
    workflowProfileCatalog:profileId=>{
      const profile=workflowProfiles[profileId];if(!profile)throw Error('workflow_profile_unavailable');
      const {assertProfile,profileDigest}=loadWorkflowModules(workflowRoot);
      assertProfile(profile,'exploration');return profileDigest(profile);
    },
    get runtimeConfigDigest(){return runtimeConfigDigest(config);},
    getRuntimeConfigDigest:()=>runtimeConfigDigest(config),
    appServerRunner: wrapLaunchRunner(createAppServerRunner({stateRoot:path.join(dataRoot,'app-servers'),machineId:workerId,workerId,bootId:launchAdmission.snapshot().boot_id,
      assertCanLaunch,profiles:appServerProfiles,docker:createAppServerDocker({assertCanLaunch}),
      assertLocalResources:createLocalResourceAdmission({workerId,diskPaths:healthDiskPaths,...(runCommand?{runCommand}:{})})}),launchAdmission),
    launchAdmission,
    scriptRunner: wrapLaunchRunner(createScriptRunner({ assertCanLaunch,stateRoot: path.join(dataRoot, 'scripts'),
      machineId: workerId, workerId, profiles: scriptProfiles,
      assertLocalResources: createLocalResourceAdmission({workerId,diskPaths:healthDiskPaths,...(runCommand?{runCommand}:{})}),
      docker: createScriptDockerAdapter({assertCanLaunch}) }),launchAdmission),
    attemptRunner,
    orchestratorRunner,
    attemptToken,
    roots,
    healthDiskPaths,
    runnerImageDigest,
  });
}


function findUntrustedWorkspaceField(value) {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = findUntrustedWorkspaceField(entry);
      if (nested) return nested;
    }
    return null;
  }
  for (const [key, nestedValue] of Object.entries(value)) {
    if (UNTRUSTED_WORKSPACE_FIELDS.has(key)) return key;
    const nested = findUntrustedWorkspaceField(nestedValue);
    if (nested) return nested;
  }
  return null;
}

async function readJson(request, maximumBytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maximumBytes) {
      const error = new Error('request_too_large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('request_json_object_required');
    }
    return parsed;
  } catch (error) {
    if (error.statusCode) throw error;
    const invalid = new Error('invalid_json');
    invalid.statusCode = 400;
    throw invalid;
  }
}

function requestErrorStatus(error) {
  if (Number.isInteger(error?.statusCode)) return error.statusCode;
  if (error?.message === 'attempt_already_exists') return 409;
  if (error?.message === 'attempt_lease_conflict') return 409;
  if (
    /(?:invalid|required|mismatch|unknown_field|not_allowed|untrusted)/i
      .test(String(error?.message ?? ''))
  ) {
    return 400;
  }
  return 500;
}

function healthSelfChecksReady(report) {
  return typeof report?.orbstack?.version === 'string'
    && report.orbstack.version !== 'unavailable'
    && report?.docker?.available === true
    && report?.tailscale?.connected === true
    && report?.callback?.reachable === true
    && report?.worktree?.root_ready === true
    && report?.container?.probe_succeeded === true
    && report?.runtime_resources?.postgres?.available === true;
}

function createFleetWorkerServer(options = {}) {
  const probeHealth = typeof options.probeHealth === 'function'
    ? options.probeHealth
    : () => probeFleetWorkerHealth(options);
  const attemptRunner = validAttemptRunner(options.attemptRunner)
    ? options.attemptRunner
    : null;
  const orchestratorRunner = validOrchestratorRunner(options.orchestratorRunner)
    ? options.orchestratorRunner
    : null;
  const attemptToken = options.attemptToken;
  const machineId = safeString(options.machineId, 'us-mac-m4');
  const sampleDisk = machineId === PRIMARY_CODING_WORKER && options.studioRoots
    && (options.platform ?? process.platform) === 'darwin'
    ? require('./studio-disk.cjs').createStudioSampler(options.studioRoots, options.studioVolume) : null;
  function healthResponse(raw) {
    const report = projectHealth(raw);
    if (sampleDisk && report.machine_id === machineId) report.studio_disk = sampleDisk();
    return report;
  }
  const maximumRequestBytes = Number.isInteger(options.maxRequestBytes)
    && options.maxRequestBytes > 0
    ? options.maxRequestBytes
    : DEFAULT_MAX_REQUEST_BYTES;
  // 完整探测（git worktree + docker 容器）单发 4-6s，超过 admission client 5s 超时；
  // 新鲜期内直接复用上次成功报告。0 = 关缓存。admission 侧证据 TTL 上限 90s，30s 缓存安全。
  const configuredHealthTtl = Number(
    options.healthCacheTtlMs ?? options.env?.CECELIA_FLEET_HEALTH_CACHE_TTL_MS,
  );
  const healthCacheTtlMs = Number.isFinite(configuredHealthTtl)
    ? Math.min(60_000, Math.max(0, Math.trunc(configuredHealthTtl)))
    : DEFAULT_HEALTH_CACHE_TTL_MS;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  let healthCache = null;
  // Shared in-flight probe, not a boolean lock: dispatch admission reads /health
  // once per run from a separate orchestrator process, so turning a mid-probe
  // caller away marks the node not-admitted. Joiners await the same probe, which
  // keeps the "never run two expensive probes at once" guarantee intact.
  let probeInFlight = null;
  let attemptReady = attemptRunner === null;
  let reconciliationFailed = false;

  if (attemptRunner) {
    Promise.resolve()
      .then(() => attemptRunner.reconcile())
      .then(() => {
        attemptReady = true;
      })
      .catch(() => {
        reconciliationFailed = true;
      });
  }

  const streamHub=options.appServerRunner?createStreamHub({runner:options.appServerRunner}):null;
  const server=http.createServer(async (request, response) => {
    if (request.url === '/coding/investigation/native') {
      if (!validBearer(request, attemptToken)) return writeJson(response, 401, {error:'unauthorized'});
      return serveManagedInvestigation(request, response, {runner:options.investigationRunner,
        token:attemptToken,machine:machineId,readJson,writeJson});
    }
    if (['/coding/runs/start', '/coding/runs/inspect', '/coding/runs/shipping'].includes(request.url)) {
      if (!validBearer(request, attemptToken)) {
        writeJson(response, 401, { error: 'unauthorized' });
        return;
      }
      await handleCodingRequest(request, response, {
        readJson, writeJson, token: attemptToken, machineId: options.machineId,
        runner: options.codingRunner,
        action: request.url.split('/').at(-1),
      });
      return;
    }
    if(request.url==='/workflows/profile-catalog'){
      if(!validBearer(request,attemptToken)){writeJson(response,401,{error:'unauthorized'});return;}
      try{
        if(request.method!=='POST'){writeJson(response,405,{error:'method_not_allowed'});return;}
        const body=await readJson(request,4096),gate=options.launchAdmission;
        if(Object.keys(body).sort().join(',')!=='profile_id,request_nonce'||!/^[a-z][a-z0-9-]{0,63}$/.test(body.profile_id??'')
          ||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(body.request_nonce??'')
          ||!gate||typeof options.workflowProfileCatalog!=='function'||!attemptReady||reconciliationFailed)throw Error('workflow_catalog_unconfirmed');
        const before=gate.snapshot(),configBefore=options.getRuntimeConfigDigest?.()??options.runtimeConfigDigest;
        const profileSha256=await options.workflowProfileCatalog(body.profile_id);
        const after=gate.snapshot(),configAfter=options.getRuntimeConfigDigest?.()??options.runtimeConfigDigest;
        if(before.boot_id!==after.boot_id||before.activity_revision!==after.activity_revision||configBefore!==configAfter
          ||!/^[a-f0-9-]{36}$/.test(after.boot_id??'')||!/^[a-f0-9]{64}$/.test(configAfter??'')||!/^[a-f0-9]{64}$/.test(profileSha256??''))throw Error('workflow_catalog_unconfirmed');
        const receipt={schema_version:'fleet-workflow-profile/v1',machine_id:machineId,request_nonce:body.request_nonce,
          profile_id:body.profile_id,profile_sha256:profileSha256,boot_id:after.boot_id,config_digest:configAfter,observed_at:new Date().toISOString()};
        writeJson(response,200,{receipt,signature:createHmac('sha256',attemptToken).update(JSON.stringify(receipt)).digest('hex')});
      }catch{writeJson(response,409,{error:'workflow_catalog_unconfirmed'});}
      return;
    }
    if(request.url?.startsWith('/workflows/')) {
      if(!validBearer(request,attemptToken)){writeJson(response,401,{error:'unauthorized'});return;}
      if(!options.workflowRunner){writeJson(response,503,{error:'workflow_runner_unconfigured'});return;}
      try {
        if(request.method!=='POST'){writeJson(response,405,{error:'method_not_allowed'});return;}
        const body=await readJson(request,maximumRequestBytes);
        const match=request.url.match(/^\/workflows\/([a-f0-9-]{36})\/(start|inspect|cancel|flush)$/);
        if(!match||match[1]!==body.run_id||!/^[a-f0-9-]{36}$/.test(body.request_nonce??'')){writeJson(response,400,{error:'workflow_identity_invalid'});return;}
        let pins;
        if(body.expected_worker_boot_id!==undefined||body.expected_worker_config_digest!==undefined){
          const boot=options.launchAdmission?.snapshot().boot_id,config=options.getRuntimeConfigDigest?.()??options.runtimeConfigDigest;
          if(!/^[a-f0-9-]{36}$/.test(body.expected_worker_boot_id??'')||!/^[a-f0-9]{64}$/.test(body.expected_worker_config_digest??'')
            ||boot!==body.expected_worker_boot_id||config!==body.expected_worker_config_digest)throw Error('workflow_worker_identity_changed');
          pins={worker_boot_id:boot,worker_config_digest:config};
        }
        const {expected_worker_boot_id:_boot,expected_worker_config_digest:_config,...runnerBody}=body;
        const result=await options.workflowRunner[match[2]](runnerBody);
        if(pins&&(options.launchAdmission?.snapshot().boot_id!==pins.worker_boot_id||(options.getRuntimeConfigDigest?.()??options.runtimeConfigDigest)!==pins.worker_config_digest))throw Error('workflow_worker_identity_changed');
        const receipt={...result,request_nonce:body.request_nonce,...pins};
        writeJson(response,200,{receipt,signature:createHmac('sha256',attemptToken).update(JSON.stringify(receipt)).digest('hex')});
      }catch(error){writeJson(response,error.statusCode===429?429:409,{error:/^workflow_[a-z_]+$/.test(error.message)?error.message:'workflow_operation_unconfirmed'});}
      return;
    }
    if(request.url?.startsWith('/app-server-streams/')) {
      try {
        const match=request.url.match(/^\/app-server-streams\/([a-f0-9-]{36})$/);
        if(request.method!=='POST'||!match||!streamHub)throw Error('appserver_stream_ticket_invalid');
        const token=request.headers.authorization?.replace(/^Bearer /,'');
        streamHub.claim(match[1],token,request,response);
        response.writeHead(200,{'content-type':'application/x-ndjson','cache-control':'no-store'});response.flushHeaders();
      } catch {writeJson(response,401,{error:'appserver_stream_ticket_invalid'});}
      return;
    }
    if(request.url?.startsWith('/app-servers/')) {
      if(!validBearer(request,attemptToken)){writeJson(response,401,{error:'unauthorized'});return;}
      if(!options.appServerRunner){writeJson(response,503,{error:'appserver_runner_unconfigured'});return;}
      try{
        if(request.method!=='POST'){writeJson(response,405,{error:'method_not_allowed'});return;}
        const body=await readJson(request,maximumRequestBytes),{request_nonce,prepare_deadline,...identity}=body;
        let result;
        if(request.url==='/app-servers/capabilities'){
          if(Object.keys(identity).length)throw Error('appserver_identity_invalid');
          result=options.appServerRunner.capabilities();
        }else{
          const match=request.url.match(/^\/app-servers\/([a-f0-9-]+)\/(start|inspect|cancel|prepare-stream)$/);
          if(!match||match[1]!==identity.reservation_id)throw Error('appserver_identity_invalid');
          if(match[2]==='prepare-stream'){
            const prepared=await streamHub.prepare(identity,{deadline:prepare_deadline});
            response.setHeader('x-appserver-stream-token',prepared.token);response.setHeader('cache-control','no-store');
            result={...identity,stream_id:prepared.stream_id,expires_at:prepared.expires_at,token_digest:createHash('sha256').update(prepared.token).digest('hex')};
          }else{if(prepare_deadline!==undefined)throw Error('appserver_identity_invalid');result=await options.appServerRunner[match[2]](identity);}
        }
        const receipt={...result,request_nonce:request_nonce??null};
        writeJson(response,receipt.status==='waiting_resources'?429:200,{receipt,signature:createHmac('sha256',attemptToken).update(JSON.stringify(receipt)).digest('hex')});
      }catch(error){writeJson(response,error.message==='worker_draining'?429:409,{error:/^(appserver_[a-z_]+|worker_draining)$/.test(error.message)?error.message:'appserver_operation_unconfirmed'});}
      return;
    }
    if(['/maintenance/baseline-proof','/maintenance/baseline-cleanup'].includes(request.url)){
      if(!validBearer(request,attemptToken)){writeJson(response,401,{error:'unauthorized'});return;}
      try{if(request.method!=='POST'||!attemptReady||reconciliationFailed||!options.baselineProbe)throw Error('worker_baseline_unconfirmed');
        const body=await readJson(request,4096);
        const attempts=await attemptRunner.maintenance(),scripts=await options.scriptRunner.maintenance(),orchestrators=await options.orchestratorRunner.maintenance(),appServers=options.appServerRunner?await options.appServerRunner.maintenance():{pending:0};
        if([attempts.pending,scripts.pending,orchestrators.preparing,orchestrators.prepared,orchestrators.running_processes,appServers.pending].some(n=>n!==0))throw Error('worker_baseline_unconfirmed');
        if(options.workflowRunner&&(await options.workflowRunner.maintenance()).pending!==0)throw Error('worker_baseline_unconfirmed');
        if(options.investigationRunner && (await options.investigationRunner.maintenance()).pending!==0)throw Error('worker_baseline_unconfirmed');
        if(options.codingRunner && options.codingRunner.maintenance().pending!==0)throw Error('worker_baseline_unconfirmed');
        const receipt=await options.baselineProbe[request.url.endsWith('cleanup')?'cleanup':'run'](body);writeJson(response,200,{receipt,signature:createHmac('sha256',attemptToken).update(JSON.stringify(receipt)).digest('hex')});
      }catch{writeJson(response,503,{error:'worker_baseline_unconfirmed'});}
      return;
    }
    if(request.url==='/maintenance/status'){
      if(!validBearer(request,attemptToken)){writeJson(response,401,{error:'unauthorized'});return;}
      try{
        if(request.method!=='POST'){writeJson(response,405,{error:'method_not_allowed'});return;}
        const body=await readJson(request,4096);
        if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(body.request_nonce??'')||Object.keys(body).some(k=>k!=='request_nonce'))throw Error('invalid_nonce');
        if(!attemptReady||reconciliationFailed)throw Error('maintenance_reconciliation_unconfirmed');
        const gate=options.launchAdmission;
        if(!gate||[attemptRunner,options.scriptRunner,options.orchestratorRunner,...(options.appServerRunner?[options.appServerRunner]:[])].some(r=>typeof r?.maintenance!=='function'))throw Error('maintenance_unconfigured');
        const configBefore=options.getRuntimeConfigDigest?.()??options.runtimeConfigDigest??null;
        const before=gate.snapshot(),attempts=await attemptRunner.maintenance(),scripts=await options.scriptRunner.maintenance(),orchestrators=await options.orchestratorRunner.maintenance(),appServers=options.appServerRunner?await options.appServerRunner.maintenance():{pending:0};
        const investigation=options.investigationRunner?await options.investigationRunner.maintenance():{pending:0};
        if(!Number.isSafeInteger(investigation.pending)||investigation.pending<0)throw Error('maintenance_unknown');
        const coding={pending:(options.codingRunner?.maintenance().pending??0)+investigation.pending};
        const workflows=options.workflowRunner?await options.workflowRunner.maintenance():{pending:0};
        const after=gate.snapshot(),configAfter=options.getRuntimeConfigDigest?.()??options.runtimeConfigDigest??null;
        const stable=before.activity_revision===after.activity_revision&&configBefore===configAfter;
        const counts=[after.maintenance_pending??0,attempts.pending,scripts.pending,orchestrators.preparing,orchestrators.prepared,orchestrators.running_processes,appServers.pending,workflows.pending,coding.pending];
        if(!counts.every(n=>Number.isSafeInteger(n)&&n>=0))throw Error('maintenance_unknown');
        const receipt={schema_version:'fleet-maintenance/v1',machine_id:machineId,...after,observed_at:new Date().toISOString(),request_nonce:body.request_nonce,config_digest:configAfter,
          in_flight_launches:Math.max(before.in_flight_launches,after.in_flight_launches),observation_stable:stable,attempts,scripts,orchestrators,app_servers:appServers,workflows,...(options.codingRunner||options.investigationRunner?{coding}:{}),
          quiescent:stable&&before.draining&&after.draining&&before.in_flight_launches===0&&after.in_flight_launches===0&&counts.every(n=>n===0)};
        writeJson(response,200,{receipt,signature:createHmac('sha256',attemptToken).update(JSON.stringify(receipt)).digest('hex')});
      }catch{writeJson(response,503,{error:'worker_maintenance_unconfirmed'});}
      return;
    }
    if (request.url?.startsWith('/scripts/')) {
      if (!validBearer(request, attemptToken)) { writeJson(response,401,{error:'unauthorized'});return; }
      if (!options.scriptRunner) { writeJson(response,503,{error:'script_runner_unconfigured'});return; }
      try {
        if (request.method !== 'POST') { writeJson(response,405,{error:'method_not_allowed'});return; }
        const body=await readJson(request,maximumRequestBytes);
        let result;
        if(request.url==='/scripts/capabilities') result=options.scriptRunner.capabilities();
        else {
          const match=request.url.match(/^\/scripts\/([a-f0-9-]+)\/(start|inspect|cancel|prepare-stream)$/);
          if(!match || match[1]!==body.reservation_id) {writeJson(response,400,{error:'script_identity_invalid'});return;}
          result=await options.scriptRunner[match[2]](body);
        }
        const receipt={...result,request_nonce:body.request_nonce??null};
        writeJson(response,receipt.status==='waiting_resources'?429:200,{receipt,signature:createHmac('sha256',attemptToken).update(JSON.stringify(receipt)).digest('hex')});
      } catch(error) {writeJson(response,error.statusCode===429?429:409,{error:/^script_[a-z_]+$/.test(error.message)?error.message:'script_operation_failed'});}
      return;
    }
    if (request.url === '/health') {
      if (request.method !== 'GET') {
        writeJson(response, 405, { error: 'method_not_allowed' });
        return;
      }
      if (healthCache && nowFn() < healthCache.expiresAt) {
        const entry = healthCache;
        const report = healthResponse(entry.report);
        const resources = report.resources;
        if (request.headers?.['x-cecelia-script-pressure'] === '1'
            && (options.platform ?? process.platform) === 'darwin'
            && nowFn() - Date.parse(report.observed_at) >= 15_000
            && Math.max(resources.cpu_pressure_percent, resources.memory_pressure_percent) >= 90) {
          const sample = () => probeScriptPressure(options, resources.cpu_cores);
          try {
            entry.scriptPressure ??= options.launchAdmission ? options.launchAdmission.track(sample) : sample();
            report.script_pressure = await entry.scriptPressure;
            if (healthCache !== entry || nowFn() >= entry.expiresAt) throw Error('expired_health');
          } catch {
            writeJson(response, 503, { error: 'health_probe_failed' });
            return;
          }
        }
        writeJson(response, 200, report);
        return;
      }
      if (!probeInFlight) {
        // Start the probe synchronously so a probe is already under way before
        // this handler yields — a deferred start would let a second request slip
        // in and open a duplicate probe.
        let started;
        try {
          started = options.launchAdmission?options.launchAdmission.track(()=>probeHealth()):Promise.resolve(probeHealth());
        } catch (error) {
          started = Promise.reject(error);
        }
        probeInFlight = started
          .then((health) => {
            if (healthCacheTtlMs > 0) {
              const effectiveTtl = healthSelfChecksReady(health)
                ? healthCacheTtlMs
                : Math.min(healthCacheTtlMs, 1_000);
              healthCache = { report: health, expiresAt: nowFn() + effectiveTtl };
            }
            return health;
          })
          .catch((error) => {
            healthCache = null;
            throw error;
          })
          .finally(() => {
            probeInFlight = null;
          });
      }

      const joined = probeInFlight;
      try {
        const health = await joined;
        writeJson(response, 200, healthResponse(health));
      } catch {
        writeJson(response, 503, { error: 'health_probe_failed' });
      }
      return;
    }

    if (request.url?.startsWith('/harness/orchestrators')) {
      if (!orchestratorRunner) {
        writeJson(response, 404, { error: 'not_found' });
        return;
      }
      if (!validBearer(request, attemptToken)) {
        writeJson(response, 401, { error: 'unauthorized' });
        return;
      }
      try {
        if (request.method === 'POST' && (request.url === '/harness/orchestrators/prepare' || /\/start$/.test(request.url))) {
          writeJson(response, 410, {error:'kernel_runtime_retired'});
          return;
        }
        if (
          request.method === 'POST'
          && request.url === '/harness/orchestrators/prepare'
        ) {
          const body = await readJson(request, maximumRequestBytes);
          writeJson(response, 202, await orchestratorRunner.prepare(body));
          return;
        }
        const orchestratorMatch = request.url.match(ORCHESTRATOR_ACTION_PATH);
        if (request.method === 'POST' && orchestratorMatch) {
          const [, orchestratorId, action] = orchestratorMatch;
          const body = await readJson(request, maximumRequestBytes);
          writeJson(
            response,
            200,
            await orchestratorRunner[action](orchestratorId, body),
          );
          return;
        }
        writeJson(response, 404, { error: 'not_found' });
      } catch (error) {
        const statusCode = requestErrorStatus(error);
        // 5xx 真实原因不回给调用方，只留服务端日志（同 attempt 段 run 2a813900 教训）。
        let errorCode = safeString(error.message, 'invalid_request');
        if (statusCode >= 500) {
          errorCode = ORCHESTRATOR_PASSTHROUGH_5XX.has(error?.message)
            ? error.message
            : 'orchestrator_operation_failed';
        }
        if (statusCode >= 500) {
          console.error(
            `[fleet-worker] orchestrator_request_failed url=${request.url}`
            + ` reason=${logCode(error?.message, 'unknown')}`
            + ` cause=${logCode(error?.cause?.message, '-')}`,
          );
        }
        writeJson(response, statusCode, { error: errorCode });
      }
      return;
    }

    if (!attemptRunner || !request.url?.startsWith('/harness/attempts')) {
      writeJson(response, 404, { error: 'not_found' });
      return;
    }
    // Let an already-resolved startup reconciliation publish readiness before
    // judging the first Attempt request. A still-running reconciliation remains
    // fail-closed after this single event-loop turn.
    if (!attemptReady && !reconciliationFailed) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!validBearer(request, attemptToken)) {
      writeJson(response, 401, { error: 'unauthorized' });
      return;
    }
    if (reconciliationFailed) {
      writeJson(response, 503, { error: 'worker_reconciliation_failed' });
      return;
    }
    if (!attemptReady) {
      writeJson(response, 503, { error: 'worker_reconciling' });
      return;
    }

    try {
      const absenceMatch=request.url.match(ATTEMPT_ABSENCE_PATH);
      if(request.method==='POST'&&absenceMatch){
        if(typeof options.attemptAbsenceProbe!=='function')throw new Error('attempt_absence_probe_unconfigured');
        const body=await readJson(request,4096),attemptId=absenceMatch[1];
        if(!UUID_PATTERN.test(attemptId)||typeof body.lease_owner!=='string'||!Number.isInteger(body.lease_generation)
          ||!/^[a-f0-9-]{36}$/.test(body.request_nonce??''))throw new Error('attempt_absence_request_invalid');
        const observed=await options.attemptAbsenceProbe({attemptId,machineId,leaseOwner:body.lease_owner,leaseGeneration:body.lease_generation});
        const receipt={contract_version:'attempt-cleanup-absence-proof/v1',status:'absent',attempt_id:attemptId,
          actual_machine_id:machineId,lease_owner:body.lease_owner,lease_generation:body.lease_generation,
          observed_at:new Date(nowFn()).toISOString(),request_nonce:body.request_nonce,checks:observed.checks,discovered_targets:observed.discovered_targets};
        if(!Array.isArray(receipt.checks)||!Array.isArray(receipt.discovered_targets)||receipt.discovered_targets.length)throw new Error('attempt_absence_proof_incomplete');
        writeJson(response,200,{receipt,signature:createHmac('sha256',attemptToken).update(JSON.stringify(receipt)).digest('hex')});return;
      }
      if (
        request.method === 'POST'
        && request.url === '/harness/attempts/prepare'
      ) {
        const body = await readJson(request, maximumRequestBytes);
        const untrustedField = findUntrustedWorkspaceField(body);
        if (untrustedField) {
          const error = new Error(`untrusted_workspace_field:${untrustedField}`);
          error.statusCode = 400;
          throw error;
        }
        const receipt = await attemptRunner.prepare(body);
        writeJson(response, 202, acceptedReceipt(receipt, attemptToken));
        return;
      }

      const actionMatch = request.url.match(ATTEMPT_ACTION_PATH);
      if (request.method === 'POST' && actionMatch) {
        const [, attemptId, action] = actionMatch;
        const body = await readJson(request, maximumRequestBytes);
        const result = await attemptRunner[action](attemptId, {
          owner: body.lease_owner,
          generation: body.lease_generation,
        });
        writeJson(
          response,
          200,
          action === 'terminal'
            ? terminalReceipt(result, attemptToken, machineId)
            : action === 'start'
              ? startReceipt(result)
              : result,
        );
        return;
      }

      writeJson(response, 404, { error: 'not_found' });
    } catch (error) {
      const statusCode = requestErrorStatus(error);
      const errorCode = statusCode >= 500
        ? 'attempt_operation_failed'
        : safeString(error.message, 'invalid_request');
      if (statusCode >= 500) {
        // 5xx 的真实原因不回给调用方（不泄露内部细节），但必须在服务端留证：
        // 2026-08-19 run 2a813900——publisher 成功后 /prepare 返回 500，run 直接死于
        // kernel_process_fatal:remote_bridge_prepare_http_500，而真因在响应体（被换成
        // 通用码）和日志（worker 一行不写）里**都看不到**，故障只能靠猜。
        console.error(
          `[fleet-worker] worker_request_failed method=${safeString(request.method, '-')}`
          + ` url=${safeString(request.url, '-')} status=${statusCode}`
          + ` reason=${safeString(error?.message, 'unknown')}`,
        );
      }
      writeJson(response, statusCode, { error: errorCode });
    }
  });
  server.once('close',()=>{streamHub?.close();options.workflowRunner?.close?.();});
  return server;
}

function parsePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65_535
    ? port
    : DEFAULT_PORT;
}

function main(env = process.env) {
  const host = safeString(env.CECELIA_FLEET_WORKER_HOST, DEFAULT_HOST);
  const port = parsePort(env.CECELIA_FLEET_WORKER_PORT);
  const runtime = createFleetWorkerRuntime({ env });
  const server = createFleetWorkerServer({
    env,
    studioRoots: runtime.studioRoots,
    baselineProbe: runtime.baselineProbe,
    getRuntimeConfigDigest: runtime.getRuntimeConfigDigest,
    appServerRunner: runtime.appServerRunner,
    launchAdmission: runtime.launchAdmission,
    scriptRunner: runtime.scriptRunner,
    codingRunner: runtime.codingRunner,
    investigationRunner: runtime.investigationRunner,
    workflowRunner: runtime.workflowRunner,
    workflowProfileCatalog:runtime.workflowProfileCatalog,
    attemptRunner: runtime.attemptRunner,
    attemptAbsenceProbe: runtime.attemptAbsenceProbe,
    orchestratorRunner: runtime.orchestratorRunner,
    attemptToken: runtime.attemptToken,
    machineId: env.CECELIA_MACHINE_ID,
    runnerImageDigest: env.CECELIA_RUNNER_DIGEST,
    repoRoot: env.CECELIA_REPO_ROOT,
    diskPaths: runtime.healthDiskPaths,
    drainMarkerPath: env.CECELIA_DRAIN_MARKER,
    callbackUrl: env.CECELIA_CALLBACK_URL,
  });
  server.listen(port, host);
  return server;
}

if (require.main === module) {
  main();
}

module.exports = {
  createAttemptAbsenceProbe,
  createFleetRepoAllowlist,
  createFleetWorkerRuntime,
  createFleetWorkerServer,
};
