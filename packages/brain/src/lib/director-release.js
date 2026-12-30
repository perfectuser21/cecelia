import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { canReadDeploymentSettlement, loadDeploymentRetentionRuntime } from './deploy-retention-runtime.js';

async function install(sha) {
  const run = promisify(execFile);
  const command = 'cd /root/cecelia && set -o pipefail && ' +
    'git --no-replace-objects show ' + sha + ':scripts/deploy/director-reconcile.sh | bash -s -- ' + sha;
  const { stdout } = await run('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
    'root@172.17.0.1', command,
  ], { timeout: 500_000, maxBuffer: 1024 * 1024 });
  return stdout.replace(/\n$/, '');
}

class DirectorFailure extends Error {
  #stage;

  constructor(stage, message) {
    super(message);
    this.#stage = stage;
  }

  static stage(error) {
    return error && typeof error === 'object' && #stage in error ? error.#stage : 'unknown';
  }
}

export const directorFailureStage = DirectorFailure.stage;

async function waitForSettlement(ledger, sha, checkIdentity) {
  const deadline = performance.now() + 5_000;
  for (;;) {
    checkIdentity();
    if (performance.now() >= deadline) throw new DirectorFailure('settlement_busy', 'Brain 结算锁忙');
    let receipt;
    try {
      receipt = await ledger.settlement(sha);
    } catch (error) {
      if (error?.code !== 'IMAGE_RETENTION_BUSY') throw new DirectorFailure('settlement', 'Brain 发布未结算');
      checkIdentity();
      await delay(Math.min(200, deadline - performance.now()));
      continue;
    }
    if (receipt?.outcome !== 'success' || receipt.git_sha !== sha) {
      throw new DirectorFailure('settlement', 'Brain 发布未结算');
    }
    return;
  }
}

export async function releaseDirector(sha, state, {
  env = process.env, loadRuntime = loadDeploymentRetentionRuntime, publish = install, f1Pool,
} = {}) {
  function checkIdentity() {
    if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || sha !== env.GIT_SHA ||
        env.ENV_REGION !== 'us' || !canReadDeploymentSettlement(state.status)) {
      throw new DirectorFailure('identity', 'Director 发布目标与现役不符');
    }
  }
  checkIdentity();
  let runtime;
  try {
    const { createRuntime } = await loadRuntime();
    runtime = await createRuntime();
  } catch {
    throw new DirectorFailure('runtime', 'Brain 结算环境不可用');
  }
  if (!runtime?.ledger) throw new DirectorFailure('runtime', 'Brain 结算环境不可用');
  await waitForSettlement(runtime.ledger, sha, checkIdentity);
  checkIdentity();
  let actual;
  try {
    actual = await publish(sha);
  } catch {
    throw new DirectorFailure('host', 'Director 宿主发布失败');
  }
  checkIdentity();
  if (actual === 'locked ' + sha) throw new DirectorFailure('host_busy', 'Director 等待宿主发布锁');
  const match = typeof actual === 'string' && /^equivalent ([a-f0-9]{40})$/.exec(actual);
  const equivalent = match && match[1] !== sha && !/^0+$/.test(match[1]);
  if (!equivalent && actual !== sha) throw new DirectorFailure('version', 'Director 运行版本不符');
  const result = equivalent
    ? { status:'equivalent', target_sha:sha, director_sha:match[1] }
    : { status:'verified', target_sha:sha, director_sha:actual };
  if (f1Pool) {
    try {
      const { confirmDeployedF1 } = await import('../f1-authority-source/deployment.js');
      result.f1 = await confirmDeployedF1(f1Pool, sha, async () => {
        await waitForSettlement(runtime.ledger, sha, checkIdentity);
        checkIdentity();
      });
    } catch {
      throw new DirectorFailure('f1', 'F1 现役授权未确认');
    }
  }
  return result;
}
