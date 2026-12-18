import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { verifyMachineAttestation } from './machine-attestation.js';

const JSON_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
});
const CANARY_WORKSPACE_SENTINEL = '/var/empty/kernel-fleet-canary';
const DISPOSABLE_CANARY_WORKSPACE_KIND = 'disposable-canary-v1';
const GITHUB_CREDENTIAL_ROLES = new Set([
  'planner',
  'proposer',
  'evaluator',
  'publisher',
]);
const CANCEL_RECEIPT_STATUSES = new Set([
  'cleaned',
  'already_clean',
  'quarantined',
]);
const INSPECT_RECEIPT_STATUSES = new Set([
  'missing',
  'prepared',
  'starting',
  'created',
  'running',
  'paused',
  'restarting',
  'removing',
  'exited',
  'dead',
  'terminal',
  'quarantined',
  'retained',
]);
const START_TERMINAL_STATUSES = new Set([
  'cleaned',
  'missing',
  'exited',
  'dead',
  'removed',
  'quarantined',
  'credential_delivery_unconfirmed',
]);
const WORKSPACE_SPEC_FIELDS = Object.freeze([
  'repo',
  'base_sha',
  'branch',
  'expected_head_sha',
  'mode',
  'run_id',
  'attempt_id',
  'frozen_baseline',
  'source_attempt_id',
]);

function isNonemptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value);
}

function requireNonempty(value, name) {
  if (!isNonemptyString(value)) {
    throw new Error(`remote_bridge_invalid_${name}`);
  }
}

function normalizeHttpUrl(value, errorCode) {
  if (!isNonemptyString(value)) {
    throw new Error(errorCode);
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(errorCode);
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new Error(errorCode);
  }

  return parsed.href.replace(/\/+$/, '');
}

function copyBridgeUrls(bridgeUrls) {
  if (!bridgeUrls || typeof bridgeUrls !== 'object' || Array.isArray(bridgeUrls)) {
    return Object.freeze(Object.create(null));
  }

  const copy = Object.create(null);
  for (const [machine, url] of Object.entries(bridgeUrls)) {
    copy[machine] = url;
  }
  return Object.freeze(copy);
}

function disposableCanaryWorkspace(bundle, attemptId) {
  if (bundle?.inputs?.worktree_path !== CANARY_WORKSPACE_SENTINEL) return null;
  return Object.freeze({
    kind: DISPOSABLE_CANARY_WORKSPACE_KIND,
    attempt_id: attemptId,
  });
}

function copyWorkspaceSpec(bundle) {
  const source = bundle?.inputs?.workspace_spec;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const copy = {};
  for (const field of WORKSPACE_SPEC_FIELDS) {
    copy[field] = source[field];
  }
  return Object.freeze(copy);
}

function copyRuntimeResources(bundle) {
  const source = bundle?.inputs?.runtime_resources;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  return Object.freeze({
    postgres: source.postgres === true,
    // node_deps（案卷式 GAN 运行时依赖）：只有 source 显式带这个字段时才透传，
    // 保持"presence-preserving"——attempt-runner.cjs taskExecutionContract
    // 拿 bundle.inputs.runtime_resources 和这里透传的 request.runtime_resources
    // 做逐字节 JSON 一致性比对，两侧字段集合必须完全对齐，不能凭空多一个默认键。
    ...(source.node_deps !== undefined ? { node_deps: source.node_deps === true } : {}),
  });
}

async function parseJson(response, operation, signal) {
  try {
    return await response.json();
  } catch {
    if (signal.aborted) {
      throw new Error(`remote_bridge_${operation}_timeout`);
    }
    throw new Error(`remote_bridge_${operation}_invalid_json`);
  }
}

export function createRemoteBridgeTransport({
  enabled,
  bridgeUrls,
  sharedSecret,
  brainUrl,
  credentialBroker,
  githubCredentialBroker,
  fetchFn = globalThis.fetch,
  now = Date.now,
  timeoutMs = 10000,
  prepareTimeoutMs = timeoutMs,
  startTimeoutMs = timeoutMs,
  prepareRetries = 3,
  prepareRetryDelayMs = 5000,
  sleepFn = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) {
  const machineUrls = copyBridgeUrls(bridgeUrls);
  const configuredSecret = sharedSecret;
  const configuredBrainUrl = brainUrl;
  const configuredCredentialBroker = credentialBroker;
  const configuredGitHubCredentialBroker = githubCredentialBroker;
  const configuredFetch = fetchFn;
  const configuredNow = now;
  const configuredTimeout = timeoutMs;
  const configuredPrepareTimeout = prepareTimeoutMs;
  const configuredStartTimeout = startTimeoutMs;

  // 第 32 批件①（issue 02c3e0ef，r58/r63/r64 三杀）：prepare 的 5xx/网络失败/超时
  // 是瞬态类故障，一次失败就 kernel_process_fatal 全 run 判死不成比例——有界重试。
  // 409 conflict 与 4xx 属语义错误，重试无意义，保持一次即抛。
  const configuredPrepareRetries = Math.max(1, Math.min(6, Number(prepareRetries) || 1));
  const configuredPrepareRetryDelay = Math.max(0, Number(prepareRetryDelayMs) || 0);
  const configuredSleep = sleepFn;
  function isRetryablePrepareError(error) {
    const message = String(error?.message ?? '');
    // timeout 不重试：deadline 是硬契约（消费 body 期间仍生效），且三杀案例全是
    // 5xx/网络错误；重试 timeout 会把单次 deadline 变成 N 倍。
    return /^remote_bridge_prepare_(http_5\d\d|request_failed)$/.test(message);
  }

  function resolveBridge(target) {
    if (enabled !== true) {
      throw new Error('remote_bridge_disabled');
    }
    if (typeof configuredSecret !== 'string' || configuredSecret.length < 32) {
      throw new Error('remote_bridge_invalid_shared_secret');
    }
    if (typeof configuredFetch !== 'function') {
      throw new Error('remote_bridge_invalid_fetch');
    }
    if (!Number.isFinite(configuredTimeout) || configuredTimeout <= 0) {
      throw new Error('remote_bridge_invalid_timeout');
    }

    const machine = target?.machine;
    requireNonempty(machine, 'machine');
    if (!Object.hasOwn(machineUrls, machine)) {
      throw new Error('remote_bridge_unknown_machine');
    }

    return {
      machine,
      bridgeUrl: normalizeHttpUrl(
        machineUrls[machine],
        'remote_bridge_invalid_bridge_url',
      ),
    };
  }

  async function request(operation, url, options, consumeResponse) {
    const operationTimeout = operation === 'prepare'
      ? configuredPrepareTimeout
      : operation === 'start'
        ? configuredStartTimeout
        : configuredTimeout;
    if (!Number.isFinite(operationTimeout) || operationTimeout <= 0) {
      throw new Error('remote_bridge_invalid_timeout');
    }
    const controller = new AbortController();
    let timedOut = false;
    let timeoutId;
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`remote_bridge_${operation}_timeout`));
      }, operationTimeout);
    });

    try {
      return await Promise.race([
        Promise.resolve().then(async () => {
          let response;
          try {
            response = await configuredFetch(url, {
              ...options,
              signal: controller.signal,
              redirect: 'error',
            });
          } catch {
            if (timedOut || controller.signal.aborted) {
              throw new Error(`remote_bridge_${operation}_timeout`);
            }
            throw new Error(`remote_bridge_${operation}_request_failed`);
          }
          return consumeResponse(response, controller.signal);
        }),
        timeout,
      ]);
    } catch (error) {
      if (timedOut || controller.signal.aborted) {
        throw new Error(`remote_bridge_${operation}_timeout`);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
      controller.abort();
    }
  }

  function authHeaders(withJson = false) {
    return withJson
      ? {
          Authorization: `Bearer ${configuredSecret}`,
          ...JSON_HEADERS,
        }
      : { Authorization: `Bearer ${configuredSecret}` };
  }

  return Object.freeze({
    async prepare({
      attempt,
      bundle,
      spec,
      target,
    } = {}) {
      const { machine, bridgeUrl } = resolveBridge(target);
      if (!Number.isFinite(configuredPrepareTimeout) || configuredPrepareTimeout <= 0) {
        throw new Error('remote_bridge_invalid_timeout');
      }
      requireNonempty(attempt?.id, 'attempt_id');
      requireNonempty(attempt?.run_id, 'run_id');
      requireNonempty(attempt?.lease_owner, 'lease_owner');
      requireNonempty(attempt?.callbackSecret, 'callback_token');

      const leaseGeneration = attempt.lease_generation ?? 0;
      if (!Number.isInteger(leaseGeneration) || leaseGeneration < 0) {
        throw new Error('remote_bridge_invalid_lease_generation');
      }

      const normalizedBrainUrl = normalizeHttpUrl(
        configuredBrainUrl,
        'remote_bridge_invalid_brain_url',
      );
      const timeoutSeconds = bundle?.constraints?.timeout_seconds;
      if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
        throw new Error('remote_bridge_invalid_attempt_timeout');
      }
      const needsGitHubCredential = GITHUB_CREDENTIAL_ROLES.has(bundle?.role);
      const needsProviderCredential = target?.provider === 'codex'
        && bundle?.role !== 'publisher';
      let deadlineAt;
      if (needsProviderCredential || needsGitHubCredential) {
        const nowMs = configuredNow();
        if (!Number.isFinite(nowMs)) {
          throw new Error('remote_bridge_invalid_clock');
        }
        const deadlineMs = nowMs + timeoutSeconds * 1000;
        if (
          !Number.isFinite(deadlineMs)
          || Math.abs(deadlineMs) > 8_640_000_000_000_000
        ) {
          throw new Error('remote_bridge_invalid_attempt_timeout');
        }
        deadlineAt = new Date(deadlineMs).toISOString();
      }
      let credentialEnvelope;
      if (needsProviderCredential) {
        if (typeof configuredCredentialBroker?.issue !== 'function') {
          throw new Error('remote_bridge_credential_broker_unavailable');
        }
        credentialEnvelope = await configuredCredentialBroker.issue({
          attemptId: attempt.id,
          machineId: machine,
          repo:bundle?.inputs?.workspace_spec?.repo,
          provider:target?.provider,
          accountId:target?.account,
          deadlineAt,
        });
        if (
          !credentialEnvelope
          || typeof credentialEnvelope !== 'object'
          || Array.isArray(credentialEnvelope)
        ) {
          throw new Error('remote_bridge_credential_envelope_invalid');
        }
      }
      let githubCredentialEnvelope;
      if (needsGitHubCredential) {
        if (typeof configuredGitHubCredentialBroker?.issue !== 'function') {
          throw new Error('remote_bridge_github_credential_broker_unavailable');
        }
        githubCredentialEnvelope = await configuredGitHubCredentialBroker.issue({
          attemptId: attempt.id,
          machineId: machine,
          repo:bundle?.inputs?.workspace_spec?.repo,
          provider:target?.provider,
          accountId:target?.account,
          deadlineAt,
        });
        if (
          !githubCredentialEnvelope
          || typeof githubCredentialEnvelope !== 'object'
          || Array.isArray(githubCredentialEnvelope)
        ) {
          throw new Error('remote_bridge_github_credential_envelope_invalid');
        }
      }
      const workspace = disposableCanaryWorkspace(bundle, attempt.id);
      const workspaceSpec = copyWorkspaceSpec(bundle);
      const runtimeResources = copyRuntimeResources(bundle);
      const attemptPrepare = () => request(
        'prepare',
        `${bridgeUrl}/harness/attempts/prepare`,
        {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({
            attempt_id: attempt.id,
            run_id: attempt.run_id,
            lease_owner: attempt.lease_owner,
            lease_generation: leaseGeneration,
            timeout_seconds: timeoutSeconds,
            target: {
              provider: target?.provider,
              account: target?.account,
              model: target?.model,
              machine: target?.machine,
              role: bundle?.role,
            },
            ...(workspaceSpec ? { workspace_spec: workspaceSpec } : {}),
            ...(runtimeResources ? { runtime_resources: runtimeResources } : {}),
            provider_spec: {
              provider: spec?.provider,
              command: spec?.command,
              args: spec?.args,
              stdin: spec?.stdin,
              output: spec?.output,
              ...(workspace ? { workspace } : {}),
            },
            ...(credentialEnvelope
              ? { credential_envelope: credentialEnvelope }
              : {}),
            ...(githubCredentialEnvelope
              ? { github_credential_envelope: githubCredentialEnvelope }
              : {}),
            callback_url: `${normalizedBrainUrl}/api/brain/harness/attempts/${encodeURIComponent(attempt.id)}/callback`,
            callback_token: attempt.callbackSecret,
          }),
        },
        async (response, signal) => {
          if (response?.status === 409) {
            throw new Error('remote_bridge_prepare_conflict');
          }
          if (response?.status !== 202) {
            // 第 61 批（失败不留原因病）：fleet 对 4xx 把结构化错误码放在响应体 {error}，
            // 只拼接白名单字符的短码，其余（含任何敏感串）一律不拼不泄。
            let bodyCode = '';
            const status = Number(response?.status);
            if (status >= 400 && status < 500) {
              // 只读 4xx（5xx 通用码无信息且既有清理契约要求不读挂起 body）；300ms 兜底防挂
              try {
                const body = await Promise.race([
                  response.json(),
                  new Promise((resolve) => { setTimeout(() => resolve(null), 300); }),
                ]);
                const candidate = String(body?.error ?? '');
                if (/^[a-zA-Z0-9_.:-]{1,80}$/.test(candidate)) bodyCode = `:${candidate}`;
              } catch { /* body 不可读时保持纯状态码 */ }
            }
            throw new Error(`remote_bridge_prepare_http_${String(response?.status)}${bodyCode}`);
          }

          const receipt = await parseJson(response, 'prepare', signal);
          if (receipt?.status !== 'accepted') {
            throw new Error('remote_bridge_prepare_not_accepted');
          }
          if (!isNonemptyString(receipt.job_id)) {
            throw new Error('remote_bridge_prepare_invalid_job_id');
          }
          if (receipt.actual_machine_id !== machine) {
            throw new Error('remote_bridge_machine_mismatch');
          }
          if (!verifyMachineAttestation({
            secret: configuredSecret,
            attemptId: attempt.id,
            machineId: receipt.actual_machine_id,
            jobId: receipt.job_id,
            attestation: receipt.attestation,
          })) {
            throw new Error('remote_bridge_attestation_invalid');
          }

          return Object.freeze({
            jobId: receipt.job_id,
            actualMachineId: receipt.actual_machine_id,
            executionTransport: 'fleet-worker',
            remoteJobId: receipt.job_id,
            attestationStatus: 'verified',
          });
        },
      );
      let lastError = null;
      for (let round = 1; round <= configuredPrepareRetries; round += 1) {
        try {
          return await attemptPrepare();
        } catch (error) {
          lastError = error;
          if (!isRetryablePrepareError(error) || round === configuredPrepareRetries) {
            throw error;
          }
          await configuredSleep(configuredPrepareRetryDelay);
        }
      }
      throw lastError ?? new Error('remote_bridge_prepare_request_failed');
    },

    async start({ attempt, target } = {}) {
      const { bridgeUrl } = resolveBridge(target);
      requireNonempty(attempt?.id, 'attempt_id');
      requireNonempty(attempt?.lease_owner, 'lease_owner');
      if (!Number.isInteger(attempt?.lease_generation) || attempt.lease_generation < 0) {
        throw new Error('remote_bridge_invalid_lease_generation');
      }

      return request(
        'start',
        `${bridgeUrl}/harness/attempts/${encodeURIComponent(attempt.id)}/start`,
        {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({
            lease_owner: attempt.lease_owner,
            lease_generation: attempt.lease_generation,
          }),
        },
        async (response, signal) => {
          if (response?.status === 409) {
            throw new Error('remote_bridge_start_conflict');
          }
          if (!response?.ok) {
            throw new Error(`remote_bridge_start_http_${String(response?.status)}`);
          }
          const result = await parseJson(response, 'start', signal);
          if (result?.attempt_id !== attempt.id) {
            throw new Error('remote_bridge_start_attempt_mismatch');
          }
          if (result?.status === 'terminal') {
            if (!START_TERMINAL_STATUSES.has(result.terminal_status)) {
              throw new Error('remote_bridge_start_invalid_terminal_status');
            }
            return Object.freeze({
              status: result.status,
              attempt_id: result.attempt_id,
              terminal_status: result.terminal_status,
            });
          }
          if (result?.status !== 'running') {
            throw new Error('remote_bridge_start_not_running');
          }
          return Object.freeze({
            status: result.status,
            attempt_id: result.attempt_id,
          });
        },
      );
    },

    async inspect({ attempt, target } = {}) {
      const { bridgeUrl } = resolveBridge(target);
      requireNonempty(attempt?.id, 'attempt_id');
      requireNonempty(attempt?.lease_owner, 'lease_owner');
      if (!Number.isInteger(attempt?.lease_generation) || attempt.lease_generation < 0) {
        throw new Error('remote_bridge_invalid_lease_generation');
      }
      return request(
        'inspect',
        `${bridgeUrl}/harness/attempts/${encodeURIComponent(attempt.id)}/inspect`,
        {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({
            lease_owner: attempt.lease_owner,
            lease_generation: attempt.lease_generation,
          }),
        },
        (response, signal) => {
          if (response?.status === 409) {
            return {
              status: 'conflict',
              attempt_id: attempt.id,
              httpStatus: 409,
            };
          }
          if (!response?.ok) {
            throw new Error(`remote_bridge_inspect_http_${String(response?.status)}`);
          }
          return parseJson(response, 'inspect', signal).then((result) => {
            if (!result || typeof result !== 'object' || Array.isArray(result)) {
              throw new Error('remote_bridge_inspect_invalid_response');
            }
            if (!isNonemptyString(result.attempt_id)) {
              throw new Error('remote_bridge_inspect_invalid_attempt_id');
            }
            if (result.attempt_id !== attempt.id) {
              throw new Error('remote_bridge_inspect_attempt_mismatch');
            }
            if (!INSPECT_RECEIPT_STATUSES.has(result.status)) {
              throw new Error('remote_bridge_inspect_invalid_status');
            }
            return Object.freeze({
              status: result.status,
              attempt_id: result.attempt_id,
              ...(isNonemptyString(result.container_id)
                ? { container_id: result.container_id }
                : {}),
              ...(isNonemptyString(result.terminal_status)
                ? { terminal_status: result.terminal_status }
                : {}),
            });
          });
        },
      );
    },

    async cancel({ attempt, target } = {}) {
      const { bridgeUrl } = resolveBridge(target);
      requireNonempty(attempt?.id, 'attempt_id');
      requireNonempty(attempt?.lease_owner, 'lease_owner');
      if (!Number.isInteger(attempt?.lease_generation) || attempt.lease_generation < 0) {
        throw new Error('remote_bridge_invalid_lease_generation');
      }

      return request(
        'cancel',
        `${bridgeUrl}/harness/attempts/${encodeURIComponent(attempt.id)}/cancel`,
        {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({
            lease_owner: attempt.lease_owner,
            lease_generation: attempt.lease_generation,
          }),
        },
        async (response, signal) => {
          if (response?.status === 404) {
            return { status: 'missing', httpStatus: 404 };
          }
          if (response?.status === 409) {
            return { status: 'rejected', httpStatus: 409 };
          }
          if (!response?.ok) {
            throw new Error(`remote_bridge_cancel_http_${String(response?.status)}`);
          }
          const result = await parseJson(response, 'cancel', signal);
          if (!result || typeof result !== 'object' || Array.isArray(result)) {
            throw new Error('remote_bridge_cancel_invalid_response');
          }
          if (!isNonemptyString(result.attempt_id)) {
            throw new Error('remote_bridge_cancel_invalid_attempt_id');
          }
          if (result.attempt_id !== attempt.id) {
            throw new Error('remote_bridge_cancel_attempt_mismatch');
          }
          if (!CANCEL_RECEIPT_STATUSES.has(result.status)) {
            throw new Error('remote_bridge_cancel_invalid_status');
          }
          return Object.freeze({
            status: result.status,
            attempt_id: result.attempt_id,
          });
        },
      );
    },

    async terminal({ attempt, target } = {}) {
      const { machine, bridgeUrl } = resolveBridge(target);
      requireNonempty(attempt?.id, 'attempt_id');
      requireNonempty(attempt?.lease_owner, 'lease_owner');
      if (!Number.isInteger(attempt?.lease_generation) || attempt.lease_generation < 0) {
        throw new Error('remote_bridge_invalid_lease_generation');
      }

      return request(
        'terminal',
        `${bridgeUrl}/harness/attempts/${encodeURIComponent(attempt.id)}/terminal`,
        {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({
            lease_owner: attempt.lease_owner,
            lease_generation: attempt.lease_generation,
          }),
        },
        async (response, signal) => {
          if (!response?.ok) {
            throw new Error(`remote_bridge_terminal_http_${String(response?.status)}`);
          }
          const receipt = await parseJson(response, 'terminal', signal);
          if (
            receipt?.attempt_id !== attempt.id
            || receipt?.actual_machine_id !== machine
            || !['cleaned', 'already_clean', 'quarantined', 'retained']
              .includes(receipt?.status)
            || !verifyMachineAttestation({
              secret: configuredSecret,
              attemptId: attempt.id,
              machineId: machine,
              jobId: `resource-cleanup:${receipt?.status}`,
              attestation: receipt?.attestation,
            })
          ) {
            throw new Error('remote_bridge_terminal_receipt_invalid');
          }
          return Object.freeze({
            status: receipt.status,
            attempt_id: receipt.attempt_id,
            actual_machine_id: receipt.actual_machine_id,
            attestation_status: 'verified',
            attestation_sha256: createHash('sha256').update(receipt.attestation).digest('hex'),
          });
        },
      );
    },
    async proveAbsence({attempt,target,requestNonce}={}) {
      const {machine,bridgeUrl}=resolveBridge(target);
      requireNonempty(attempt?.id,'attempt_id');requireNonempty(attempt?.lease_owner,'lease_owner');requireNonempty(requestNonce,'request_nonce');
      if(!Number.isInteger(attempt?.lease_generation)||attempt.lease_generation<0)throw new Error('remote_bridge_invalid_lease_generation');
      return request('absence-proof',`${bridgeUrl}/harness/attempts/${encodeURIComponent(attempt.id)}/absence-proof`,{
        method:'POST',headers:authHeaders(true),body:JSON.stringify({lease_owner:attempt.lease_owner,lease_generation:attempt.lease_generation,request_nonce:requestNonce})},
      async(response,signal)=>{if(!response?.ok)throw new Error(`remote_bridge_absence_proof_http_${String(response?.status)}`);
        const envelope=await parseJson(response,'absence-proof',signal),receipt=envelope?.receipt,signature=envelope?.signature;
        const expected=createHmac('sha256',configuredSecret).update(JSON.stringify(receipt)).digest();
        let actual;try{actual=Buffer.from(signature??'','hex');}catch{actual=Buffer.alloc(0);}
        if(receipt?.attempt_id!==attempt.id||receipt?.actual_machine_id!==machine||actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new Error('remote_bridge_absence_proof_invalid');
        return Object.freeze({...receipt,attestation_status:'verified',attestation_sha256:createHash('sha256').update(signature).digest('hex')});});
    },
  });
}
