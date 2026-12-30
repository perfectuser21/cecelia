import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { record } from '../ci/deploy-evidence.mjs';
import { directorChanged } from '../../packages/brain/src/lib/director-inputs.js';

const { GITHUB_SHA: target, BRAIN_URL, DEPLOY_TOKEN } = process.env;
const verifyF1 = process.argv[3] === '--verify-f1';
const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);

function verifyEquivalent(actual, sha) {
  if (!validSha(actual) || actual === sha) throw new Error('Director 版本身份无效');
  execFileSync('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', actual, sha], { timeout: 10_000 });
  if (directorChanged(actual, sha, process.cwd())) throw new Error('Director 运行输入不一致');
}

async function settledTarget(reportPath) {
  if (!reportPath) return target;
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  if (report.schema !== 'brain-deploy-preflight/v1' || report.target_sha !== target) {
    throw new Error('Brain 预检身份不符');
  }
  if (report.action === 'deploy' && report.deploy_required === true) return target;
  if (report.deploy_required !== false || !/^[a-f0-9]{64}$/.test(report.baseline_tree_hash)
      || report.baseline_tree_hash !== report.target_tree_hash) throw new Error('缺少 Brain 等价证明');
  if (report.action === 'already_current' && report.actual_runtime_sha === target) return target;
  if (report.action !== 'no_brain_change') throw new Error('Brain 预检未通过');
  verifyEquivalent(report.actual_runtime_sha, target);
  return report.actual_runtime_sha;
}

const failureStages = new Set(['identity', 'runtime', 'settlement_busy', 'settlement', 'host', 'host_busy', 'version', 'f1']);

const attempts = [];
async function reconcile(sha) {
  // 备份共用发布锁。只对明确未进入发布的请求延长等待，每轮仍重新核验现役版本。
  const lockDeadline = performance.now() + 30 * 60_000;
  let lockWaits = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(BRAIN_URL + '/api/brain/deploy', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(540_000),
        headers: { Authorization: 'Bearer ' + DEPLOY_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'director', sha, ...(verifyF1 && {verify_f1:true}) }),
      });
      const observation = {http:response.status};
      attempts.push(observation);
      if (response.status === 200) return await response.json();
      if (response.status === 503) {
        const body = await response.json().catch(() => null);
        const stage = failureStages.has(body?.stage) ? body.stage : 'unknown';
        observation.stage = stage;
        process.stderr.write('Director 503 stage=' + stage + '\n');
      } else {
        await response.body?.cancel();
      }
      const busy = observation.stage === 'host_busy';
      if (busy) lockWaits++;
      const exhausted = busy
        ? lockWaits >= 20 || performance.now() + attempt * 1000 + 90_000 > lockDeadline
        : attempt - lockWaits >= 3;
      if (exhausted || ![408, 429, 500, 502, 503, 504].includes(response.status)) {
        process.stderr.write('Director 发布被拒绝 ' + response.status + '\n');
        process.exitCode = 1;
        return;
      }
    } catch (error) {
      if (attempts.length < attempt) attempts.push({error:error.name === 'TimeoutError' ? 'timeout' : 'network'});
      if (attempt - lockWaits >= 3 || (error.name !== 'TimeoutError' && !error.cause?.code)) throw error;
    }
    process.stderr.write('Director 核对未取得回执，将重新核对现役版本\n');
    await delay(attempt * 1000);
  }
}

let directorSha, f1;
try {
  if (process.argv.length > 4 || (process.argv[3] && !verifyF1)) throw Error('发布参数无效');
  if (!validSha(target) || !DEPLOY_TOKEN || !BRAIN_URL) throw new Error('缺少发布身份');
  const sha = await settledTarget(process.argv[2]);
  const result = await reconcile(sha);
  if (!process.exitCode) {
    if (result.target_sha !== sha) throw new Error('Director 发布目标不符');
    if (result.status === 'equivalent') {
      verifyEquivalent(result.director_sha, sha);
    } else if (result.status !== 'verified' || result.director_sha !== sha) {
      throw new Error('未确认 Director 现役版本');
    }
    if (verifyF1) {
      const proof = result.f1;
      if (proof?.status !== 'verified' || proof.runtime_sha !== sha || !validSha(proof.revision)
          || typeof proof.digest !== 'string' || !/^[a-f0-9]{64}$/.test(proof.digest)) {
        throw Error('未确认 F1 现役授权');
      }
      f1 = {status:'verified', runtime_sha:sha, revision:proof.revision, digest:proof.digest};
    }
    directorSha = result.director_sha;
    process.stdout.write(`Director 已核对运行版本 ${result.director_sha}，主线目标 ${target}，Brain ${sha}\n`);
  }
} catch {
  process.stderr.write('Director 发布身份或回执校验失败\n');
  process.exitCode = 1;
} finally {
  record(process.argv[2], target, report => {
    report.stages ??= {};
    report.stages.director = directorSha ? 'passed' : 'failed';
    if (verifyF1) report.f1 = f1 ?? {status:'failed'};
    report.director = {attempts, actual_sha:directorSha ?? null};
  });
}
