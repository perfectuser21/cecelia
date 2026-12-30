import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chmod, readFile, rm, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { commandsFor } from '../run-basic-check.mjs';
import { fixture, git, runtime, certificatePath, consumerDigest } from './helpers/brain-deploy-preflight-fixture.mjs';

const files = ['native-agent-deploy', 'managed-pr-resume', 'managed-investigation-release', 'concurrency']
  .map(name => 'scripts/ci/__tests__/basic-' + name + '.test.mjs');

async function reviewed(t) {
  const f = await fixture(t);
  await f.put('package.json', '{}');
  await f.put('package-lock.json', '{"packages":{"packages/mcp-readonly":{}}}');
  for (const path of files) await f.put(path, "import 'node:test';");
  const consumer = consumerDigest(f.root);
  const tree = git(f.root, 'ls-tree', '-rz', git(f.root, 'write-tree'));
  const records = tree.split('\0').filter(Boolean).filter(line => ![certificatePath, ...files].includes(line.split('\t')[1]));
  await f.put(certificatePath, JSON.stringify({
    schema: 'brain-deploy-certification/v2', policy_id: 'brain-deploy-separate-tests-v2',
    consumer_tree_sha256: consumer, test_consumer_tree_sha256: createHash('sha256').update(records.join('\0') + '\0').digest('hex'),
  }));
  const base = f.commit();
  runtime(f, base);
  async function check(env = {}) {
    const target = f.commit();
    const result = await f.run(target, [], {
      GITHUB_ACTIONS:'true', GITHUB_EVENT_NAME:'push', GITHUB_REF:'refs/heads/main', GITHUB_SHA:target,
      GITHUB_JOB:'brain-deploy', GITHUB_RUN_ID:'25', GITHUB_RUN_ATTEMPT:'1', ...env,
    });
    assert.equal(result.code, 0, result.stderr);
    return result.report;
  }
  return Object.assign(f, { base, check });
}

test('#7600 单改并发测试须留在必需检查，混改工作流或相邻测试仍部署', async t => {
  const f = await reviewed(t);
  const path = 'scripts/ci/__tests__/basic-concurrency.test.mjs';
  const scripts = commandsFor('scripts').filter(step => step.command === 'node' && step.args.includes('--test'));
  assert.ok(scripts.some(step => step.args.includes(path)));
  await f.put(path, await readFile(new URL('./basic-concurrency.test.mjs', import.meta.url)));
  const proof = await f.check();
  assert.equal(proof.action, 'no_brain_change');
  assert.deepEqual(proof.certified_excluded_changed_paths, [path]);
  assert.equal(proof.stages.snapshot, 'skipped');
  for (const extra of ['.github/workflows/ci.yml', 'scripts/ci/__tests__/basic-workflow.test.mjs']) {
    git(f.root, 'reset', '--hard', f.base);
    await f.put(path, 'changed');
    await f.put(extra, 'changed');
    assert.equal((await f.check()).action, 'deploy', extra);
  }
});

test('主线独立测试只复用实际原生回执，按组件核对双端认证', async t => {
  const f = await reviewed(t);
  for (const path of files) {
    await f.put(path, "import test from 'node:test'; test('ok', () => {});");
    const proof = await f.check();
    assert.equal(proof.action, 'no_brain_change');
    assert.equal(proof.actual_runtime_sha, f.base);
    assert.equal(proof.native_receipt.git_sha, f.base);
    assert.equal(proof.observed_at.length, 2);
    assert.equal(proof.baseline_tree_hash, proof.target_tree_hash);
    assert.equal(proof.certification_consumer_tree_sha256, proof.observed_consumer_tree_sha256);
    assert.equal(proof.certification_consumer_tree_sha256, proof.baseline_consumer_tree_sha256);
    assert.ok(proof.certified_excluded_changed_paths.includes(path));
    assert.equal(proof.component_proof, 'required_scripts_tests');
  }
});

test('缺主线验收、混改、指向、文件异常、认证变化与已发布消费者漂移均不复用', async t => {
  const f = await reviewed(t);
  for (const env of [{GITHUB_JOB:'checks'}, {GITHUB_SHA:f.base}, {FORCE_BRAIN_DEPLOY:'1'}]) {
    await f.put(files[0], JSON.stringify(env));
    assert.equal((await f.check(env)).action, 'deploy');
  }
  for (const path of ['.prd.md', 'apps/dashboard/src/App.css', 'packages/mcp-readonly/src/director-reads.js',
    'scripts/ci/__tests__/basic-unknown.test.mjs', 'package-lock.json', certificatePath]) {
    git(f.root, 'reset', '--hard', f.base);
    await f.put(files[0], 'changed');
    await f.put(path, 'changed');
    assert.equal((await f.check()).action, 'deploy', path);
  }
  const name = join(f.root, files[0]);
  for (const change of [() => chmod(name, 0o755), () => rm(name),
    async () => { await rm(name); await symlink('other', name); }, () => f.put(files[0], 'a\0b')]) {
    git(f.root, 'reset', '--hard', f.base);
    await change();
    assert.equal((await f.check()).action, 'deploy');
  }
  git(f.root, 'reset', '--hard', f.base);
  await f.put('packages/brain/Dockerfile', 'COPY scripts/ci/ /app/');
  runtime(f, f.commit());
  await f.put(files[0], 'changed');
  assert.equal((await f.check()).reason, 'certification_expired');
});

test('真实 Director 入口核对现役 SHA，不把测试提交写成现役版本', async t => {
  const f = await reviewed(t);
  await f.put(files[0], 'changed');
  const proof = await f.check();
  const requests = [];
  const f1 = {status:'verified', runtime_sha:f.base, revision:f.base, digest:'a'.repeat(64)};
  f.post = async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ status:'verified', target_sha:f.base, director_sha:f.base, ...(requests.length>1 && {f1}) }));
  };
  const report = join(f.root, 'report.json');
  const entry = fileURLToPath(new URL('../../deploy/director-ci.mjs', import.meta.url));
  const deploy = () => promisify(execFile)(process.execPath, [entry, report, '--verify-f1'], {
    cwd:f.root, env:{ PATH:process.env.PATH, GITHUB_SHA:proof.target_sha, BRAIN_URL:f.url, DEPLOY_TOKEN:'fixture' },
  });
  await assert.rejects(deploy(), '旧版缺 F1 回读时必须阻断发布确认');
  await deploy();
  assert.deepEqual(requests, Array(2).fill({ mode:'director', sha:f.base, verify_f1:true }));
  const final = JSON.parse(await readFile(report));
  assert.equal(final.director.actual_sha, f.base);
  assert.deepEqual(final.f1, f1);
  assert.equal(final.result, 'passed');
});

test('纯前端缺独立交付回执，旧五路径也不能与测试合并排除', async t => {
  const f = await reviewed(t);
  await f.put('apps/dashboard/src/App.css', 'body {}');
  const dashboard = await f.check();
  assert.equal(dashboard.action, 'deploy');
  assert.equal(dashboard.impact_shadow.dashboard, 'delivery_unverified');
  git(f.root, 'reset', '--hard', f.base);
  await f.put('.prd.md', 'updated');
  assert.equal((await f.check()).action, 'no_brain_change');
  await f.put(files[0], 'changed');
  assert.equal((await f.check()).action, 'deploy');
});
