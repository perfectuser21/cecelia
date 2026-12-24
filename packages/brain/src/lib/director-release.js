import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { canReadDeploymentSettlement, loadDeploymentRetentionRuntime } from './deploy-retention-runtime.js';

const run = promisify(execFile);

async function install(sha) {
  const command = 'cd /root/cecelia && set -o pipefail && ' +
    'git --no-replace-objects show ' + sha + ':scripts/deploy/director-reconcile.sh | bash -s -- ' + sha;
  const { stdout } = await run('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
    'root@172.17.0.1', command,
  ], { timeout: 500_000, maxBuffer: 1024 * 1024 });
  return stdout.replace(/\n$/, '');
}

export async function releaseDirector(sha, state, {
  env = process.env, loadRuntime = loadDeploymentRetentionRuntime, publish = install,
} = {}) {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || sha !== env.GIT_SHA ||
      env.ENV_REGION !== 'us' || !canReadDeploymentSettlement(state.status)) {
    throw new Error('Director 发布目标与现役不符');
  }
  const { createRuntime } = await loadRuntime();
  const runtime = await createRuntime();
  const receipt = await runtime?.ledger.settlement(sha);
  if (receipt?.outcome !== 'success' || receipt.git_sha !== sha ||
      !canReadDeploymentSettlement(state.status)) throw new Error('Brain 发布未结算');
  const actual = await publish(sha);
  const match = typeof actual === 'string' && /^equivalent ([a-f0-9]{40})$/.exec(actual);
  if (match && match[1] !== sha && !/^0+$/.test(match[1])) {
    return { status: 'equivalent', target_sha: sha, director_sha: match[1] };
  }
  if (actual !== sha) throw new Error('Director 运行版本不符');
  return { status: 'verified', target_sha: sha, director_sha: actual };
}
