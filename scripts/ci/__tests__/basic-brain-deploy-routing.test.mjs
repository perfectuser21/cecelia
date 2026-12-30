import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {deployStages} from '../../../packages/brain/src/lib/deploy-stages.js';
import {parse} from 'yaml';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const workflow = parse(readFileSync(join(source, '.github/workflows/ci.yml'), 'utf8'));
const deployJob = workflow.jobs['brain-deploy'];
const runs = deployJob.steps.filter(step => step.run && /gate3-trigger-deploy|gate3-wait-deploy|run-brain-deploy/.test(step.run));

function runShell(script, cwd, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('bash', ['-e', '-c', script], {cwd, env, detached: true});
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      reject(new Error('isolated workflow shell timed out: ' + output));
    }, 15000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolvePromise({code, output}); });
  });
}

async function scenario(t, {same = false, brainChanged = false, force = false, cancelled = false, afterPost, invalidReceipt = false, rejectPost = false, failWait = false, stale = false, expired = false, switchFailure, oldReceipt = false, timeout = false} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-deploy-routing-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'home'));
  const env = {PATH: process.env.PATH, HOME: join(dir, 'home'), LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    DEPLOY_TOKEN: 'synthetic-fixture-only', REQUIRE_EXACT_SHA: '1',
    POLL_INTERVAL_S: '0', MAX_POLLS: '2', MAX_RETRIGGER: afterPost ? '2' : '0',
    GITHUB_OUTPUT: join(dir, 'outputs'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    RUNNER_TEMP: join(dir, 'runner'), FORCE_BRAIN_DEPLOY: force ? '1' : '0'};
  const git = (...args) => execFileSync('git', args, {cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  git('init', '-b', 'cp-fixture');
  git('config', 'core.hooksPath', '/dev/null');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'isolated fixture');
  function put(path, content) { mkdirSync(dirname(join(dir, path)), {recursive: true}); writeFileSync(join(dir, path), content); }
  for (const name of ['deploy-evidence.mjs', 'gate3-trigger-deploy.sh', 'gate3-wait-deploy.sh', 'run-brain-deploy.sh', 'brain-deploy-preflight.mjs']) {
    const path = 'scripts/ci/' + name;
    if (existsSync(join(source, path))) { mkdirSync(dirname(join(dir, path)), {recursive: true}); copyFileSync(join(source, path), join(dir, path)); }
  }
  put('packages/brain/server.js', 'export const current = 1;\n');
  put('scripts/ops/us-vps/opc-watchdog.sh', '#!/bin/bash\ntrue\n');
  git('add', '.'); git('commit', '-qm', 'fixture baseline');
  const ignored = new Set(['.prd.md', '.dod.md', 'DoD.md',
    'scripts/ops/us-vps/opc-watchdog.sh', 'scripts/ops/__tests__/watchdog/retired-brief.test.sh',
    'scripts/ci/brain-deploy-certification.json']);
  const consumerTree = execFileSync('git', ['ls-tree', '-rz', '--full-tree', 'HEAD'], {cwd: dir, env})
    .toString('utf8').split('\0').filter(entry => entry && !ignored.has(entry.slice(entry.indexOf('\t') + 1)))
    .map(entry => entry + '\0').join('');
  put('scripts/ci/brain-deploy-certification.json', JSON.stringify({schema: 'brain-deploy-certification/v1',
    policy_id: 'brain-deploy-git-tree-five-paths-v1', consumer_tree_sha256: createHash('sha256').update(consumerTree).digest('hex')}));
  git('add', '.'); git('commit', '-qm', 'fixture explicit certification');
  const baseline = git('rev-parse', 'HEAD');
  put(brainChanged ? 'packages/brain/server.js' : 'scripts/ops/us-vps/opc-watchdog.sh', brainChanged ? 'export const current = 2;\n' : '#!/bin/bash\n: new-monitor\n');
  git('add', '.'); git('commit', '-qm', 'fixture target');
  let target = git('rev-parse', 'HEAD');
  let actual = stale || same ? target : baseline;
  if (stale) { git('reset', '--hard', baseline); target = baseline; }
  const requests = [];
  const log = 'cecelia-deploy-2026-12-25T07-57-27-987Z.log';
  const image = 'sha256:' + 'a'.repeat(64);
  put('logs/' + log, ['DO_NOT_RECORD', 'build passed', 'us_import passed',
    failWait ? 'snapshot mac_capacity' : 'snapshot passed', ...failWait ? [] : ['switch running']]
    .map(stage => 'RELEASE_STAGE ' + (expired ? baseline : target) + ' ' + stage + ' ' + image + ' 11111111-1111-4111-8111-111111111111\n').join(''));
  const receipt = () => ({deployment_id: '11111111-1111-4111-8111-111111111111', outcome: 'success',
    image_id: 'sha256:' + 'a'.repeat(64), container_id: 'b'.repeat(64), version: '1.445.296', git_sha: actual,
    confirmed_at: new Date().toISOString(), actor: 'brain-deploy:fixture',
    business_readback: {protocol: 'brain-release-readback/v1', status: 'passed', scope: 'read_only',
      container_id: 'b'.repeat(64), task_count: 1, task_sample_sha256: 'c'.repeat(64), external_services: 'not_evaluated'}});
  // A stable receipt belongs to the live runtime; GET must never create a new receipt.
  const confirmedAt = new Date().toISOString();
  let directorFails = true;
  const server = createServer(async (req, res) => {
    requests.push({method: req.method, path: req.url});
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/api/brain/deploy') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      assert.equal(req.headers.authorization, 'Bearer synthetic-fixture-only');
      assert.equal(JSON.parse(raw).sha, target);
      if (JSON.parse(raw).mode === 'director') {
        assert.equal(JSON.parse(raw).verify_f1,true);
        requests.at(-1).director = true;
        res.writeHead(directorFails ? 403 : 200);
        directorFails = false;
        res.end(JSON.stringify({status: 'verified', target_sha: target, director_sha: target, f1:{status:'verified',runtime_sha:target,revision:target,digest:'a'.repeat(64)}}));
        return;
      }
      if (rejectPost) { res.writeHead(403); res.end('{}'); return; }
      if (afterPost && requests.filter(r => r.method === 'POST').length === 1) {
        res.writeHead(afterPost === 'busy' ? 409 : 202).end('{}');
        return;
      }
      actual = target; res.writeHead(202); res.end(JSON.stringify({log, token:'DO_NOT_RECORD'})); return;
    }
    if (req.method === 'GET' && req.url === '/api/brain/health') {
      res.end(JSON.stringify({status: 'healthy', version: '1.445.296', git_sha: actual,
        runtime: {isolated: false, background_automation: true}})); return;
    }
    if (req.method === 'GET' && req.url === '/api/brain/deploy/status') {
      if (afterPost && requests.some(r => r.method === 'POST') && actual !== target) {
        if (afterPost === 'rolled_back') return res.end(JSON.stringify({status:'rolled_back', git_sha:actual}));
        if (afterPost === 'delayed' && requests.at(-2).method === 'GET') actual = target;
      }
      if (cancelled) return res.end(JSON.stringify({status:'cancelled', git_sha:actual}));
      const settlement = {...receipt(), confirmed_at: confirmedAt};
      if (oldReceipt) settlement.deployment_id = '22222222-2222-4222-8222-222222222222';
      const release = await deployStages(dir, req.headers['x-cecelia-deploy-log']);
      const log_path = switchFailure === 'same' ? '/logs/' + log
        : switchFailure === 'other' ? '/logs/' + log.replace('07-57', '08-57') : undefined;
      res.end(JSON.stringify({release, log_path, error:'DO_NOT_RECORD', status: timeout && actual === target ? 'running' : (failWait || switchFailure) && actual === target ? 'failed' : 'success', git_sha: actual,
        settled: !(invalidReceipt && actual === baseline), settlement})); return;
    }
    res.writeHead(404); res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  env.BRAIN_URL = 'http://127.0.0.1:' + server.address().port;
  env.GITHUB_SHA = target;
  let result = {code: 0, output: ''};
  assert.ok(runs.length > 0, 'workflow must execute its actual release path');
  for (const step of runs) {
    result = await runShell(step.run, dir, env);
    if (result.code !== 0) break;
  }
  return {result, requests, baseline, target, actual, dir, env};
}

test('actual main CI shell avoids POST for a certified independent watchdog change', async t => {
  const s = await scenario(t);
  assert.equal(s.result.code, 0, s.result.output);
  assert.equal(s.requests.filter(r => r.method === 'POST').length, 0, 'independent host watchdog changes must not trigger a Brain release');
  assert.equal(s.actual, s.baseline, 'do not relabel the actual production SHA');
  const report = JSON.parse(readFileSync(join(s.dir, 'runner/brain-deploy-preflight/report.json'), 'utf8'));
  assert.equal(report.deploy_required, false);
  assert.equal(report.actual_runtime_sha, s.baseline);
  assert.equal(report.target_sha, s.target);
  assert.equal(report.host_ops_installation, 'not_evaluated');
  assert.deepEqual(report.impact_shadow.inputs, ['unknown'], '缺失旁路程序仍沿用认证决定');
});

for (const [name, options] of [
  ['runtime code changes', {brainChanged: true}],
  ['an unconfirmed native receipt', {invalidReceipt: true}],
  ['explicit force', {force: true}],
  ['same SHA forced', {force:true, same:true, brainChanged:true}],
]) {
  test('actual main CI shell retains exact target deployment for ' + name, async t => {
    const s = await scenario(t, options);
    assert.equal(s.result.code, 0, s.result.output);
    assert.equal(s.requests.filter(r => r.method === 'POST').length, 1);
    assert.equal(s.actual, s.target);
  });
}

for (const [name, options] of [['POST denial', {rejectPost: true}], ['failed native settlement', {failWait: true}]]) {
  test('actual main CI shell fails on ' + name, async t => {
    const s = await scenario(t, {...options, brainChanged: true});
    assert.notEqual(s.result.code, 0, s.result.output);
  });
}

test('one existing main release job keeps fixed SHA checkout and exact-SHA gate', () => {
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['security','checks','runtime-integration','codeql','foundation-release-verification','ci-passed','brain-deploy'].sort());
  assert.match(deployJob.if, /github\.event_name == 'push'/);
  assert.match(deployJob.if, /refs\/heads\/main/);
  assert.match(deployJob.if, /ci-passed/);
  assert.equal(deployJob.env.REQUIRE_EXACT_SHA, '1');
  assert.ok(deployJob.steps.some(step => step.with?.ref === '${{ github.sha }}'));
});

test('actual main CI shell rejects older target without POST or waiter retry', async t => {
  const s = await scenario(t, {stale: true});
  assert.notEqual(s.result.code, 0, s.result.output);
  assert.equal(s.requests.filter(r => r.method === 'POST').length, 0);
  assert.notEqual(s.actual, s.target);
  const report = JSON.parse(readFileSync(join(s.dir, 'runner/brain-deploy-preflight/report.json'), 'utf8'));
  assert.equal(report.action, 'rejected'); assert.equal(report.reason, 'target_stale');
});


for (const option of ['success', 'failWait', 'expired', 'oldReceipt', 'timeout']) {
  test('真实发布入口按请求和 SHA 绑定阶段且不输出响应正文 ' + option, async t => {
    const s = await scenario(t, {brainChanged:true, [option]:true});
    const raw = readFileSync(join(s.dir, 'runner/brain-deploy-preflight/report.json'), 'utf8');
    assert.doesNotMatch(raw + s.result.output, /DO_NOT_RECORD/);
    const report = JSON.parse(raw);
    assert.equal(report.stages.queue, 'accepted');
    assert.equal(report.stages.build, option === 'expired' ? 'unknown' : 'passed');
    assert.equal(report.stages.us_import, option === 'expired' ? 'unknown' : 'passed');
    assert.equal(s.requests.filter(r => r.method === 'POST').length, 1);
    if (option === 'failWait' || option === 'timeout') {
      assert.notEqual(s.result.code, 0);
      assert.equal(report.settlement, option === 'timeout' ? 'timeout' : 'failed');
      assert.equal(report.actual_image_id, undefined);
      if (option === 'failWait') assert.equal(report.stages.snapshot, 'mac_capacity');
    } else {
      assert.equal(s.result.code, 0, s.result.output);
      assert.equal(report.actual_image_id, 'sha256:' + 'a'.repeat(64));
      assert.equal(report.stages.switch, ['expired','oldReceipt'].includes(option) ? 'unknown' : 'passed');
    }
  });
}

for (const owner of ['same', 'other', 'missing']) {
  test('全局失败只归因到对应发布的切换阶段 ' + owner, async t => {
    const s = await scenario(t, {brainChanged:true, switchFailure:owner});
    const report = JSON.parse(readFileSync(join(s.dir, 'runner/brain-deploy-preflight/report.json'), 'utf8'));
    assert.equal(s.result.code, 1);
    assert.equal(report.settlement, 'failed');
    assert.equal(report.stages.switch, owner === 'same' ? 'failed' : 'unknown');
    assert.equal(report.result, owner === 'same' ? 'switch_failed' : 'unknown_failure');
  });
}

test('同一已结算提交连续三次不重建，Director 失败后仅补 Director', async t => {
  const {result, requests, dir, env} = await scenario(t, {same:true, brainChanged:true});
  const report = () => JSON.parse(readFileSync(join(dir, 'runner/brain-deploy-preflight/report.json'), 'utf8'));
  const actions = [];
  for (let i = 0; i < 3; i++) {
    const step = i ? await runShell(runs[0].run, dir, env) : result;
    assert.equal(step.code, 0, step.output);
    actions.push(report().action);
  }
  assert.deepEqual(actions, Array(3).fill('already_current'));
  const director = deployJob.steps.find(step => step.run?.includes('director-ci.mjs')).run;
  for (const expected of ['failed', 'passed']) {
    if (expected === 'passed') assert.equal((await runShell(runs[0].run, dir, env)).code, 0);
    const check = await runShell(director, source, env);
    assert.equal(check.code, expected === 'passed' ? 0 : 1, check.output);
    const {stages, action, native_receipt} = report();
    assert.equal(action, 'already_current');
    assert.equal(native_receipt.git_sha, env.GITHUB_SHA);
    assert.equal(stages.director, expected);
    assert.equal(stages.build, 'skipped');
    assert.equal(stages.snapshot, 'skipped');
  }
  assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => r.director), [true, true]);
});

test('同版发布中持续忙，CI 拒绝发布且不触发请求', async t => {
  const s = await scenario(t, {same:true, timeout:true});
  assert.notEqual(s.result.code, 0);
  assert.equal(s.requests.filter(r => r.method === 'POST').length, 0);
  assert.equal(s.requests.filter(r => r.path.endsWith('/status')).length, 3);
});

test('强制发布也不能将已结算的后继回退到旧提交', async t => {
  const s = await scenario(t, {stale:true, force:true});
  assert.notEqual(s.result.code, 0, s.result.output);
  assert.equal(s.requests.some(r => r.method === 'POST'), false);
});

for (const afterPost of ['delayed', 'busy', 'rolled_back']) {
  test('发布队列仅在明确冲突后重发 ' + afterPost, async t => {
    const s = await scenario(t, {brainChanged:true, afterPost});
    assert.equal(s.result.code, afterPost === 'rolled_back' ? 1 : 0, s.result.output);
    assert.equal(s.requests.filter(r => r.method === 'POST').length, afterPost === 'busy' ? 2 : 1);
    assert.equal(s.actual, afterPost === 'rolled_back' ? s.baseline : s.target);
  });
}

test('前次取消且结算不明时强制发布也不得写入', async t => {
  const s = await scenario(t, {force:true, cancelled:true});
  assert.notEqual(s.result.code, 0);
  assert.match(s.result.output, /DEPLOY_ORDER_UNKNOWN/);
  assert.equal(s.requests.some(r => r.method === 'POST'), false);
});
