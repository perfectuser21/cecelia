import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const revisionPattern = /^[a-f0-9]{40}$/;
const regressionPath = 'tests/regression/foundation-native-skills/run.mjs';
const minutes = 60_000;
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+$/;
export const required = ['repository', 'worker-sha', 'worker-config', 'skills-root', 'skills-sha',
  'node-version', 'npm-version', 'output-dir'];

export function readOptions(args = process.argv.slice(2)) {
  const options = Object.fromEntries(required.map(name => [name, { type: 'string' }]));
  const { values } = parseArgs({ args, options: { ...options, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('用法：node tests/regression/foundation-native-skills/stage.mjs ' +
      required.map(name => `--${name} <值>`).join(' '));
    console.log('受管发布入口：node scripts/ops/release-native-worker.mjs --help');
    console.log('从本地 origin/main 的固定 Git SHA 暂存 Mac Worker。输出目录须新建。\n' +
      '此命令只负责暂存和回归。发行方须读回 ready.json 并核对 Worker、Skill 和报告身份后决定是否激活。');
    return null;
  }
  if (required.some(name => !values[name])) throw Error('options_missing');
  if (![values['worker-sha'], values['skills-sha']].every(sha => revisionPattern.test(sha))) {
    throw Error('invalid_sha');
  }
  if (![values['node-version'], values['npm-version']].every(version => versionPattern.test(version))) {
    throw Error('invalid_toolchain_version');
  }
  return values;
}

function gitRead(repository, args) {
  const result = spawnSync('git', ['-C', repository, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: minutes,
  });
  if (result.status !== 0) throw Error('git_preflight_failed');
  return result.stdout.trim();
}

function configureEnvironment() {
  const allowed = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TERM', 'LANG', 'LC_ALL'];
  const install = {};
  for (const key of allowed) {
    if (process.env[key] !== undefined) install[key] = process.env[key];
  }
  install.PATH = [path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  const regression = { ...install };
  for (const key of ['CODEX_HOME', 'XDG_CONFIG_HOME', 'FOUNDATION_E2E_DATABASE_URL']) {
    if (process.env[key] !== undefined) regression[key] = process.env[key];
  }
  return { install, regression };
}

function runStage(stages, name, command, args, { log, stdout = log, timeout, env, cwd }) {
  const started = Date.now();
  const result = spawnSync(command, args, { stdio: ['ignore', stdout, log],
    env, cwd, timeout, killSignal: 'SIGKILL' });
  const reason = result.error?.code === 'ETIMEDOUT' ? 'timeout' :
    (result.status === 0 ? 'passed' : 'failed');
  stages.push({ name, duration_ms: Date.now() - started, outcome: reason, exit_code: result.status });
  if (reason !== 'passed') throw Error(`${name}_${reason}`);
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

export function stage(values) {
  if (process.platform !== 'darwin') throw Error('macos_required');
  const repository = fs.realpathSync(values.repository);
  const skillsRepository = fs.realpathSync(values['skills-root']);
  const config = fs.realpathSync(values['worker-config']);
  const workerSha = values['worker-sha'];
  const skillsSha = values['skills-sha'];
  gitRead(repository, ['merge-base', '--is-ancestor', workerSha, 'refs/remotes/origin/main']);
  gitRead(skillsRepository, ['cat-file', '-e', `${skillsSha}^{commit}`]);
  const runnerBlob = gitRead(repository, ['rev-parse', `${workerSha}:${regressionPath}`]);
  const { install, regression } = configureEnvironment();
  if (process.versions.node !== values['node-version']) throw Error('node_version_mismatch');
  const npm = spawnSync('npm', ['--version'], { encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'], env: install, timeout: minutes });
  if (npm.status !== 0 || npm.stdout.trim() !== values['npm-version']) throw Error('npm_version_mismatch');
  const requestedOutput = path.resolve(values['output-dir']);
  const output = path.join(fs.realpathSync(path.dirname(requestedOutput)), path.basename(requestedOutput));
  fs.mkdirSync(output, { mode: 0o700 });
  const candidate = path.join(output, 'candidate');
  const regressionOutput = path.join(output, 'regression');
  const archive = path.join(output, 'candidate.tar');
  const stages = [];
  const start = Date.now();
  const identity = { phase: 'pre_activation', activation_performed: false,
    worker_sha: workerSha, skills_sha: skillsSha, runner_blob: runnerBlob,
    node_version: process.versions.node, npm_version: npm.stdout.trim() };
  const log = fs.openSync(path.join(output, 'stage.log'), 'wx', 0o600);

  try {
    fs.mkdirSync(candidate, { mode: 0o700 });
    const archiveFile = fs.openSync(archive, 'wx', 0o600);
    try {
      runStage(stages, 'archive', 'git', ['-C', repository, 'archive', workerSha],
        { log, stdout: archiveFile, timeout: 3 * minutes, env: install });
    } finally {
      fs.closeSync(archiveFile);
    }
    runStage(stages, 'extract', 'tar', ['-xf', archive, '-C', candidate],
      { log, timeout: 3 * minutes, env: install });
    fs.unlinkSync(archive);
    const runner = path.join(candidate, regressionPath);
    if (gitRead(repository, ['hash-object', runner]) !== runnerBlob) throw Error('runner_blob_mismatch');
    runStage(stages, 'dependencies', 'npm', ['ci', '--workspace=packages/brain', '--omit=dev',
      '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'],
      { log, timeout: 8 * minutes, env: install, cwd: candidate });
    runStage(stages, 'regression', process.execPath, [runner, '--worker-root', candidate,
      '--worker-config', config, '--skills-root', skillsRepository, '--skills-revision', skillsSha,
      '--output-dir', regressionOutput], { log, timeout: 20 * minutes, env: regression });
    if (gitRead(repository, ['hash-object', runner]) !== runnerBlob) throw Error('runner_blob_mismatch');
    const report = path.join(regressionOutput, 'report.json');
    const reportBytes = fs.readFileSync(report);
    const { centralRevision, runs, closeoutProbe } = JSON.parse(reportBytes);
    const complete = Array.isArray(runs) && runs.length === 4 && runs.every((item, i) =>
      item?.number === 101 + i && item.mcpActivityDigestMatches === true && item.adbCli === true &&
      item.noRolloutErrors === true && item.businessResources === false &&
      item.agentStatus === 'needs_review' && item.closeout === 'blocked');
    if (centralRevision !== skillsSha || !complete ||
        closeoutProbe?.synthetic_reported_status !== 'completed' ||
        closeoutProbe.synthetic_reconciled_status !== 'blocked' ||
        closeoutProbe.synthetic_reconciliation_reason !== 'foundation_workflow_verification_required') {
      throw Error('report_invalid');
    }
    const receipt = {
      schema: 'foundation-native-worker-staging/v1', status: 'ready', ...identity,
      candidate, report, report_sha256: createHash('sha256').update(reportBytes).digest('hex'),
      elapsed_ms: Date.now() - start, stages,
    };
    const pendingReceipt = path.join(output, 'ready.json.pending');
    writeJson(pendingReceipt, receipt);
    fs.renameSync(pendingReceipt, path.join(output, 'ready.json'));
  } catch (error) {
    const reason = /^[a-z]+(?:_[a-z]+)+$/.test(error.message) ? error.message : 'staging_file_error';
    writeJson(path.join(output, 'failed.json'), {
      schema: 'foundation-native-worker-staging/v1', status: 'failed', ...identity,
      reason, elapsed_ms: Date.now() - start, stages,
    });
    throw Error(reason);
  } finally {
    fs.closeSync(log);
  }
  return { status: 'ready', worker_sha: workerSha, output };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) try {
  const values = readOptions();
  if (values) console.log(JSON.stringify(stage(values)));
} catch (error) {
  const reason = /^[a-z]+(?:_[a-z]+)+$/.test(error.message) ? error.message : 'staging_input_error';
  console.error(`原生 Worker 暂存失败（${reason}）。已建输出目录时请查看 failed.json 和 stage.log。`);
  process.exitCode = 1;
}
