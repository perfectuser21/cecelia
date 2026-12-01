import { describe, expect, it, vi } from 'vitest';
// 本文件只验证模拟 worker 传输；真实隔离由 production-transport-isolation 覆盖。
vi.mock('../runtime-safety.js', () => ({ assertExternalExecutionAllowed: () => {} }));

import { resolvePrimaryWorkerId } from '../machine-registry.js';
import { signMachineAttestation } from './machine-attestation.js';
import {
  createHistoricalCleanupTransport,
  createProductionExecutionTransport as createActualProductionTransport,
  DEFAULT_LOCAL_MACHINE_ID,
  DEFAULT_REMOTE_BRIDGE_PREPARE_TIMEOUT_MS,
  DEFAULT_REMOTE_BRIDGE_START_TIMEOUT_MS,
  DEFAULT_REMOTE_BRIDGE_TIMEOUT_MS,
} from './production-transport.js';

// 本文件仅验证传输协议；目录DB权威由真实PG集成用例验证。
const createProductionExecutionTransport=options=>createActualProductionTransport({...options,
 executionAuthority:async(_method,input,run)=>run(input,{canonical_id:input?.target?.machine,endpoints:{worker:options.env?.[`FLEET_WORKER_${input?.target?.machine?.toUpperCase().replaceAll('-','_')}_URL`]}})});

const CALLBACK_URL = 'http://brain.internal:5221';
const SHARED_SECRET = 'fleet-worker-secret-at-least-32-bytes';
const ATTEMPT_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '11111111-1111-4111-8111-111111111111';
const BASE_SHA = '0123456789abcdef0123456789abcdef01234567';
const ENVELOPE = Object.freeze({
  contract_version: 'credential-envelope/v1',
  credential_ref: '33333333-3333-4333-8333-333333333333',
  attempt_id: ATTEMPT_ID,
  account_id: 'team1',
  machine_id: 'us-mac-m4',
  issued_at: '2026-07-27T12:00:00.000Z',
  expires_at: '2026-07-27T14:00:00.000Z',
  payload_hash: `sha256:${'a'.repeat(64)}`,
  payload: 'eyJ0b2tlbnMiOnsiYWNjZXNzX3Rva2VuIjoic2VjcmV0In19',
});
const GITHUB_ENVELOPE = Object.freeze({
  contract_version: 'github-credential-envelope/v1',
  credential_ref: '44444444-4444-4444-8444-444444444444',
  attempt_id: ATTEMPT_ID,
  machine_id: 'us-mac-m4',
  issued_at: '2026-07-27T12:00:00.000Z',
  expires_at: '2026-07-27T13:00:00.000Z',
  payload_hash: `sha256:${'b'.repeat(64)}`,
  payload: 'Z2l0aHViX3BhdF90ZXN0',
});
const MACHINE_URLS = {
  'us-mac-m4': 'http://us-worker.internal:5231',
  'xian-mac-m4': 'http://xian-m4-worker.internal:5231',
  'xian-mac-m1': 'http://xian-m1-worker.internal:5231',
};

function configuredEnv(overrides = {}) {
  return {
    KERNEL_FLEET_REMOTE_ENABLED: 'true',
    KERNEL_FLEET_BRIDGE_TOKEN: SHARED_SECRET,
    KERNEL_FLEET_REMOTE_CALLBACK_BASE_URL: CALLBACK_URL,
    FLEET_WORKER_US_MAC_M4_URL: MACHINE_URLS['us-mac-m4'],
    FLEET_WORKER_XIAN_MAC_M4_URL: MACHINE_URLS['xian-mac-m4'],
    FLEET_WORKER_XIAN_MAC_M1_URL: MACHINE_URLS['xian-mac-m1'],
    ...overrides,
  };
}

function prepareInput(machine) {
  return {
    attempt: {
      id: ATTEMPT_ID,
      run_id: RUN_ID,
      role: 'generator',
      callbackSecret: 'local-callback-token',
      lease_owner: 'dispatcher-local',
      lease_generation: 0,
    },
    bundle: {
      role: 'generator',
      inputs: {
        task_id: 'task-local',
        execution_surface: 'fleet-worker',
        workspace_spec: {
          repo: 'perfectuser21/cecelia',
          base_sha: BASE_SHA,
          branch: 'cp-07272050-unified-worker',
          expected_head_sha: null,
          mode: 'read-write',
          run_id: RUN_ID,
          attempt_id: ATTEMPT_ID,
        },
      },
      constraints: { read_only: false, timeout_seconds: 3600 },
    },
    spec: {
      provider: 'codex',
      command: 'codex',
      args: ['exec', '--json'],
      stdin: 'run through the selected Fleet Worker',
      output: { format: 'jsonl' },
      cwd: '/Users/operator/must-not-cross-machines',
      environment: { MUST_NOT: 'cross the Worker boundary' },
    },
    task: { id: 'task-local' },
    target: {
      provider: 'codex',
      account: 'team1',
      model: 'gpt-5',
      machine,
    },
    leaseClaimed: true,
  };
}

function acceptedResponse(machine) {
  const jobId = `container-${machine}`;
  return {
    ok: true,
    status: 202,
    json: vi.fn(async () => ({
      status: 'accepted',
      job_id: jobId,
      actual_machine_id: machine,
      attestation: signMachineAttestation({
        secret: SHARED_SECRET,
        attemptId: ATTEMPT_ID,
        machineId: machine,
        jobId,
      }),
    })),
  };
}

describe('production execution transport', () => {
  // 派生锁（文档性断言）：锁 DEFAULT_LOCAL_MACHINE_ID 与 primary 角色解析同源。
  // 注意它无法侦测「字面量写回」回归——那由 scripts/ci/__tests__/machine-registry-role-guard.test.sh
  // 的全仓 grep 守卫执法（禁 'us-mac-m4' 出现在判断逻辑）。
  it('DEFAULT_LOCAL_MACHINE_ID 由 primary 角色派生（禁字面量）', () => {
    expect(DEFAULT_LOCAL_MACHINE_ID).toBe(resolvePrimaryWorkerId());
  });

  it('exposes absence proof through the historical cleanup transport used by the server', () => {
    const transport = createHistoricalCleanupTransport({ env: configuredEnv() });
    expect(transport.proveAbsence).toBeTypeOf('function');
  });

  it('forwards the exact attempt lease when cancelling through the production transport', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: vi.fn(async () => ({ status: 'cleaned', attempt_id: ATTEMPT_ID })),
    }));
    const transport = createProductionExecutionTransport({
      env: configuredEnv(),
      fetchFn,
    });

    await expect(transport.cancel({
      attempt: {
        id: ATTEMPT_ID,
        lease_owner: 'attempt-dispatcher-exact',
        lease_generation: 17,
      },
      target: { machine: DEFAULT_LOCAL_MACHINE_ID },
    })).resolves.toEqual({ status: 'cleaned', attempt_id: ATTEMPT_ID });

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0][0]).toBe(
      `${MACHINE_URLS[DEFAULT_LOCAL_MACHINE_ID]}/harness/attempts/${ATTEMPT_ID}/cancel`,
    );
    expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({
      lease_owner: 'attempt-dispatcher-exact',
      lease_generation: 17,
    });
  });

  it('gives heavy Fleet prepare its own budget without widening normal control requests', async () => {
    expect(DEFAULT_REMOTE_BRIDGE_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_REMOTE_BRIDGE_PREPARE_TIMEOUT_MS).toBe(180_000);
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 90_000));
        return acceptedResponse(DEFAULT_LOCAL_MACHINE_ID);
      });
      const transport = createProductionExecutionTransport({
        env: configuredEnv(),
        fetchFn,
        credentialBroker: { issue: vi.fn(async () => ENVELOPE) },
        githubCredentialBroker: { issue: vi.fn(async () => GITHUB_ENVELOPE) },
      });

      const outcome = transport.prepare(prepareInput(DEFAULT_LOCAL_MACHINE_ID))
        .then(() => 'resolved', (error) => error.message);
      await vi.advanceTimersByTimeAsync(90_000);

      await expect(outcome).resolves.toBe('resolved');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives start its own budget above the generic control-request timeout (credential FIFO write under real load can run past 60s)', async () => {
    expect(DEFAULT_REMOTE_BRIDGE_START_TIMEOUT_MS).toBe(120_000);
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 90_000));
        return {
          ok: true,
          status: 200,
          json: vi.fn(async () => ({ status: 'running', attempt_id: ATTEMPT_ID })),
        };
      });
      const transport = createProductionExecutionTransport({
        env: configuredEnv(),
        fetchFn,
      });

      const outcome = transport.start({
        attempt: {
          id: ATTEMPT_ID,
          lease_owner: 'dispatcher-local',
          lease_generation: 0,
        },
        target: { machine: DEFAULT_LOCAL_MACHINE_ID },
      }).then(() => 'resolved', (error) => error.message);
      await vi.advanceTimersByTimeAsync(90_000);

      await expect(outcome).resolves.toBe('resolved');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts an exact prepared Attempt without requiring prepare-only configuration', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: vi.fn(async () => ({ status: 'running', attempt_id: ATTEMPT_ID })),
    }));
    const transport = createProductionExecutionTransport({
      env: configuredEnv({ KERNEL_FLEET_REMOTE_CALLBACK_BASE_URL: undefined }),
      fetchFn,
    });

    await expect(transport.start({
      attempt: {
        id: ATTEMPT_ID,
        lease_owner: 'dispatcher-local',
        lease_generation: 0,
      },
      target: { machine: DEFAULT_LOCAL_MACHINE_ID },
    })).resolves.toEqual({ status: 'running', attempt_id: ATTEMPT_ID });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it.each(Object.keys(MACHINE_URLS))(
    'fails closed for %s when unified Worker execution is not configured',
    async (machine) => {
      const fetchFn = vi.fn();
      const spawnDetached = vi.fn();
      const transport = createProductionExecutionTransport({
        fetchFn,
        spawnDetached,
      });

      await expect(transport.prepare(prepareInput(machine))).rejects.toThrow(
        `execution_transport_unavailable:${machine}`,
      );
      expect(fetchFn).not.toHaveBeenCalled();
      expect(spawnDetached).not.toHaveBeenCalled();
    },
  );

  it.each(Object.entries(MACHINE_URLS))(
    'routes %s through its server-owned Fleet Worker URL',
    async (machine, workerUrl) => {
      const fetchFn = vi.fn(async () => acceptedResponse(machine));
      const spawnDetached = vi.fn();
      const transport = createProductionExecutionTransport({
        env: configuredEnv(),
        fetchFn,
        spawnDetached,
        credentialBroker: {
          issue: vi.fn(async ({ machineId }) => ({
            ...ENVELOPE,
            machine_id: machineId,
          })),
        },
        githubCredentialBroker: {
          issue: vi.fn(async ({ machineId }) => ({
            ...GITHUB_ENVELOPE,
            machine_id: machineId,
          })),
        },
      });

      await expect(transport.prepare(prepareInput(machine))).resolves.toEqual({
        jobId: `container-${machine}`,
        actualMachineId: machine,
        executionTransport: 'fleet-worker',
        remoteJobId: `container-${machine}`,
        attestationStatus: 'verified',
      });
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(fetchFn.mock.calls[0][0]).toBe(`${workerUrl}/harness/attempts/prepare`);
      const body = JSON.parse(fetchFn.mock.calls[0][1].body);
      expect(body.workspace_spec).toEqual(
        prepareInput(machine).bundle.inputs.workspace_spec,
      );
      expect(body.credential_envelope).toEqual({
        ...ENVELOPE,
        machine_id: machine,
      });
      expect(body).not.toHaveProperty('github_credential_envelope');
      expect(JSON.stringify(body)).not.toMatch(
        /worktree_path|workspace_path|\/Users\/operator/,
      );
      expect(spawnDetached).not.toHaveBeenCalled();
    },
  );

  it('forwards only the server-owned bounded runtime resource request to the Worker', async () => {
    const fetchFn = vi.fn(async () => acceptedResponse(DEFAULT_LOCAL_MACHINE_ID));
    const transport = createProductionExecutionTransport({
      env: configuredEnv(),
      fetchFn,
      credentialBroker: { issue: vi.fn(async () => ENVELOPE) },
      githubCredentialBroker: { issue: vi.fn(async () => GITHUB_ENVELOPE) },
    });
    const input = prepareInput(DEFAULT_LOCAL_MACHINE_ID);
    input.attempt.role = 'evaluator';
    input.bundle.role = 'evaluator';
    input.bundle.inputs.runtime_resources = { postgres: true };

    await transport.prepare(input);

    const body = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(body.runtime_resources).toEqual({ postgres: true });
    expect(JSON.stringify(body.runtime_resources)).not.toMatch(
      /url|password|cookie|token|secret/i,
    );
  });

  it.each([
    ['missing US URL', { FLEET_WORKER_US_MAC_M4_URL: undefined }, DEFAULT_LOCAL_MACHINE_ID],
    ['missing Xian URL', { FLEET_WORKER_XIAN_MAC_M4_URL: undefined }, 'xian-mac-m4'],
    ['missing shared secret', { KERNEL_FLEET_BRIDGE_TOKEN: undefined }, DEFAULT_LOCAL_MACHINE_ID],
    ['missing callback URL', {
      KERNEL_FLEET_REMOTE_CALLBACK_BASE_URL: undefined,
    }, DEFAULT_LOCAL_MACHINE_ID],
  ])('fails closed for %s without contacting any Worker', async (
    _case,
    overrides,
    machine,
  ) => {
    const fetchFn = vi.fn();
    const spawnDetached = vi.fn();
    const transport = createProductionExecutionTransport({
      env: configuredEnv(overrides),
      fetchFn,
      spawnDetached,
    });

    await expect(transport.prepare(prepareInput(machine))).rejects.toThrow(
      `execution_transport_unavailable:${machine}`,
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('fails closed without a credential broker for configured Codex execution', async () => {
    const fetchFn = vi.fn();
    const transport = createProductionExecutionTransport({
      env: configuredEnv(),
      fetchFn,
    });

    await expect(transport.prepare(prepareInput(DEFAULT_LOCAL_MACHINE_ID))).rejects.toThrow(
      'remote_bridge_credential_broker_unavailable',
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
