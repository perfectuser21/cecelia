import { createTransportAuthority } from '../execution-directory/transport-authority.js';
import { currentWorkerUrls } from '../execution-directory/directory.js';
import { resolvePrimaryWorkerId } from '../machine-registry.js';
import { assertExternalExecutionAllowed } from '../runtime-safety.js';
import { createRemoteBridgeTransport } from './remote-bridge-transport.js';

export const DEFAULT_LOCAL_MACHINE_ID = resolvePrimaryWorkerId();
export const DEFAULT_WORKER_BRAIN_URL = 'http://host.docker.internal:5221';
export const DEFAULT_REMOTE_BRIDGE_TIMEOUT_MS = 60_000;
export const DEFAULT_REMOTE_BRIDGE_PREPARE_TIMEOUT_MS = 180_000;
// start 要等 docker start + credential FIFO 写入（entrypoint.sh 真正打开读端）都完成
// 才返回；真实负载下（并发 attempt 抢 CPU/virtiofs）FIFO 写入实测能逼近甚至撞上
// 通用 60s 控制请求超时（remote_bridge_start_timeout），掩盖 attempt-runner 自己
// 更具体的 attempt_*_credential_fifo_write_failed 错误。给 start 单独更大预算，
// 不再和 inspect/cancel/terminal 这类轻量轮询共用 60s 桶。
export const DEFAULT_REMOTE_BRIDGE_START_TIMEOUT_MS = 120_000;

function isValidHttpBaseUrl(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !parsed.username
      && !parsed.password
      && !parsed.search
      && !parsed.hash
    );
  } catch {
    return false;
  }
}

function guardWorkerConfiguration(worker, {
  env,
  enabled,
  workerUrls,
  sharedSecret,
  callbackBaseUrl,
}) {
  const assertAvailable = (input, { requireWorkspace = false } = {}) => {
    assertExternalExecutionAllowed();
    assertExternalExecutionAllowed(env);
    const machine = input?.target?.machine;
    const workerUrl = workerUrls?.[machine];
    const workspaceSpec = input?.bundle?.inputs?.workspace_spec;
    if (
      enabled !== true
      || !isValidHttpBaseUrl(workerUrl)
      || typeof sharedSecret !== 'string'
      || sharedSecret.length < 32
      || (
        requireWorkspace
        && (
          !isValidHttpBaseUrl(callbackBaseUrl)
          || input?.bundle?.inputs?.execution_surface !== 'fleet-worker'
          || !workspaceSpec
          || typeof workspaceSpec !== 'object'
          || Array.isArray(workspaceSpec)
        )
      )
    ) {
      throw new Error(`execution_transport_unavailable:${String(machine)}`);
    }
  };
  return Object.freeze({
    async prepare(input) {
      assertAvailable(input, { requireWorkspace: true });
      return worker.prepare(input);
    },
    async start(input) {
      assertAvailable(input);
      return worker.start(input);
    },
    async inspect(input) {
      assertAvailable(input);
      return worker.inspect(input);
    },
    async cancel(input) {
      assertAvailable(input);
      return worker.cancel(input);
    },
    async terminal(input) {
      assertAvailable(input);
      return worker.terminal(input);
    },
    async proveAbsence(input) {
      assertAvailable(input);
      return worker.proveAbsence(input);
    },
  });
}

/**
 * 纯函数：从 env 描述 fleet execution transport 的就绪态（启动自检 / /health 暴露）。
 * 绝不回显密钥本身，只报告是否配置及长度是否达标（与 guardWorkerConfiguration 同阈值 32）。
 *
 * 2026-08-16 09:38Z 生产实证：Brain 容器被不带 --env-file 的 compose 重建后
 * KERNEL_FLEET_BRIDGE_TOKEN 为空，此前只在第一次 attempt 用到 transport 时才炸
 * （execution_transport_unavailable），callback 503 无限重试直到 run lease 过期。
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {{enabled:boolean,status:'ready'|'unavailable'|'disabled',reason:?string,
 *           shared_secret_configured:boolean,worker_machines:string[]}}
 */
export function describeFleetTransportReadiness(env = process.env) {
  const enabled = env.KERNEL_FLEET_REMOTE_ENABLED === 'true';
  const sharedSecret = env.KERNEL_FLEET_BRIDGE_TOKEN;
  const workerMachines = Object.entries({
    'us-mac-m4': env.FLEET_WORKER_US_MAC_M4_URL,
    'xian-mac-m4': env.FLEET_WORKER_XIAN_MAC_M4_URL,
    'xian-mac-m1': env.FLEET_WORKER_XIAN_MAC_M1_URL,
  }).filter(([, url]) => isValidHttpBaseUrl(url)).map(([machine]) => machine);
  const secretConfigured = typeof sharedSecret === 'string' && sharedSecret.length >= 32;
  let status = 'ready';
  let reason = null;
  if (!enabled) {
    status = 'disabled';
  } else if (typeof sharedSecret !== 'string' || sharedSecret.length === 0) {
    status = 'unavailable';
    reason = 'shared_secret_missing';
  } else if (sharedSecret.length < 32) {
    status = 'unavailable';
    reason = 'shared_secret_too_short';
  } else if (workerMachines.length === 0) {
    status = 'unavailable';
    reason = 'worker_urls_missing';
  }
  return Object.freeze({
    enabled,
    status,
    reason,
    shared_secret_configured: secretConfigured,
    worker_machines: workerMachines,
  });
}

export function createProductionExecutionTransport({
  env = {},
  pool,
  executionAuthority = createTransportAuthority({pool}),
  localMachineId = DEFAULT_LOCAL_MACHINE_ID,
  fetchFn,
  credentialBroker,
  githubCredentialBroker,
  remoteBridgeTimeoutMs,
  remoteBridgePrepareTimeoutMs,
  remoteBridgeStartTimeoutMs,
} = {}) {
  if (localMachineId !== DEFAULT_LOCAL_MACHINE_ID) {
    throw new Error(`invalid_local_execution_machine_id:${String(localMachineId)}`);
  }
  const enabled = env.KERNEL_FLEET_REMOTE_ENABLED === 'true';

  const sharedSecret = env.KERNEL_FLEET_BRIDGE_TOKEN;
  const callbackBaseUrl = env.KERNEL_FLEET_REMOTE_CALLBACK_BASE_URL;
  const configuredPrepareTimeout = remoteBridgePrepareTimeoutMs
    ?? (
      env.KERNEL_FLEET_PREPARE_TIMEOUT_MS == null
      || env.KERNEL_FLEET_PREPARE_TIMEOUT_MS === ''
        ? (remoteBridgeTimeoutMs ?? DEFAULT_REMOTE_BRIDGE_PREPARE_TIMEOUT_MS)
        : Number(env.KERNEL_FLEET_PREPARE_TIMEOUT_MS)
    );
  const configuredStartTimeout = remoteBridgeStartTimeoutMs
    ?? (
      env.KERNEL_FLEET_START_TIMEOUT_MS == null
      || env.KERNEL_FLEET_START_TIMEOUT_MS === ''
        ? (remoteBridgeTimeoutMs ?? DEFAULT_REMOTE_BRIDGE_START_TIMEOUT_MS)
        : Number(env.KERNEL_FLEET_START_TIMEOUT_MS)
    );
  return Object.freeze(Object.fromEntries(['prepare','start','inspect','cancel','terminal'].map(method=>[method,async input=>{
    assertExternalExecutionAllowed();assertExternalExecutionAllowed(env);
    return executionAuthority(method,input,async(trusted,node)=>{
      const workerUrls=node?{[node.canonical_id]:node.endpoints.worker}:currentWorkerUrls();
      const worker=createRemoteBridgeTransport({enabled,bridgeUrls:workerUrls,sharedSecret,brainUrl:callbackBaseUrl,
        credentialBroker,githubCredentialBroker,fetchFn,timeoutMs:remoteBridgeTimeoutMs??DEFAULT_REMOTE_BRIDGE_TIMEOUT_MS,
        prepareTimeoutMs:configuredPrepareTimeout,startTimeoutMs:configuredStartTimeout});
      return guardWorkerConfiguration(worker,{env,enabled,workerUrls,sharedSecret,callbackBaseUrl})[method](trusted);
    });
  }])));

}

export function createHistoricalCleanupTransport({
  env = {},
  fetchFn,
  remoteBridgeTimeoutMs = DEFAULT_REMOTE_BRIDGE_TIMEOUT_MS,
} = {}) {
  const enabled = env.KERNEL_FLEET_REMOTE_ENABLED === 'true';
  const sharedSecret = env.KERNEL_FLEET_BRIDGE_TOKEN;
  return Object.freeze(Object.fromEntries(['inspect', 'terminal', 'proveAbsence'].map((method) => [method, async (input) => {
    assertExternalExecutionAllowed();
    assertExternalExecutionAllowed(env);
    const workerUrls = currentWorkerUrls();
    const worker = createRemoteBridgeTransport({
      enabled,
      bridgeUrls: workerUrls,
      sharedSecret,
      fetchFn,
      timeoutMs: remoteBridgeTimeoutMs,
    });
    return guardWorkerConfiguration(worker, {
      env,
      enabled,
      workerUrls,
      sharedSecret,
    })[method](input);
  }])));
}
