import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, existsSync, lstatSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parse} from 'acorn';
import {commandsFor} from '../run-basic-check.mjs';
import {validateTestDatabaseUrl} from '../../../packages/brain/src/__tests__/integration/suggestion-plan-db-url-guard.mjs';
import {assertRetiredQaDatabase} from '../../../packages/brain/src/__tests__/integration/retired-qa-db-guard.mjs';

const required = [
  'src/__tests__/integration/task-run-projection-race.pg.integration.test.js',
  'src/__tests__/integration/task-run-projection-lock.pg.integration.test.js',
  'src/__tests__/integration/task-run-projection-stale.pg.integration.test.js',
  'src/__tests__/integration/external-exec-orphan-liveness.integration.test.js',
  'src/__tests__/integration/device-job-foundation.pg.integration.test.js',
  'src/__tests__/integration/graph-multi-repo-current.pg.integration.test.js',
  'src/__tests__/integration/org-map-current-contracts.pg.integration.test.js',
  'src/__tests__/integration/task-ability-compatibility.pg.integration.test.js',
  'src/__tests__/integration/repository-onboarding.pg.integration.test.js',
  'src/__tests__/integration/reasoning-governance-contract.pg.integration.test.js',
  'src/__tests__/integration/task-lease-device-pool.pg.integration.test.js',
  'src/__tests__/integration/retired-qa-cancel.pg.integration.test.js',
  'src/__tests__/integration/executor-startup-headed-owner.pg.integration.test.js',
  'src/__tests__/integration/auto-pool-ownership.pg.integration.test.js',
  'src/__tests__/integration/suggestion-plan-callback.pg.integration.test.js',
  'src/__tests__/integration/workflow-common-terminal.pg.integration.test.js',
  'src/__tests__/integration/verified-merge-reconciliation.pg.integration.test.js',
  'src/__tests__/integration/direct-recovery.pg.integration.test.js',
  'src/__tests__/integration/workflow-authoring-freeze.pg.integration.test.js',
  'src/__tests__/integration/workflow-live.pg.integration.test.js',
  'src/__tests__/integration/canvas-batch-source.pg.integration.test.js',
  'src/__tests__/integration/audio-source-plans.pg.integration.test.js',
];
function selected() {
  const steps = commandsFor('brain-integration');
  const step = steps.find(step => required.every(file => step.args.includes(file)));
  assert.ok(step, '现役租约、原生owner防孤儿误回队及公共Runner终态PG合同必须实际进入PR跑道');
  assert.ok(step.cwd.endsWith('/packages/brain'));
  assert.ok(step.args.includes('../../scripts/ci/deep-integration.config.mjs'));
  assert.equal(step.ciScratchDatabase, true);
  assert.ok(!step.args.includes('--passWithNoTests'));
  const migration = steps.findIndex(row => row.args.includes('src/migrate.js'));
  assert.ok(migration >= 0 && migration < steps.indexOf(step));
  return step;
}

test('现役关键PG合同在真实数据库迁移之后进入现有Brain集成跑道', selected);

test('退役 QA 只在独立 scratch 或 CI 显式指定的测试库执行', () => {
  assertRetiredQaDatabase('cecelia_scratch', { DB_NAME: 'cecelia_scratch' });
  assertRetiredQaDatabase('cecelia_test', { CI: 'true', DB_NAME: 'cecelia_test' });
  for (const DB_NAME of ['cecelia', 'other_test', '', undefined]) {
    assert.throws(() => assertRetiredQaDatabase(DB_NAME || 'cecelia_test', { CI: 'true', DB_NAME }));
  }
  assert.throws(() => assertRetiredQaDatabase('cecelia_test', { CI: 'false', DB_NAME: 'cecelia_test' }));
  assert.throws(() => assertRetiredQaDatabase('cecelia', { CI: 'true', DB_NAME: 'cecelia_test' }));
});

test('完成回调和 Toonflow 显式交付通过私有数据库入口进入每个 PR，不能只留夜间', () => {
  const steps = commandsFor('brain-integration');
  const step = steps.find(row => row.command === 'node' && row.args[0] === 'scripts/ci/run-debt-pg.mjs');
  assert.ok(step, '完成回调死锁回归没有进入必需PR集成检查');
  assert.deepEqual(step.args, ['scripts/ci/run-debt-pg.mjs', '--file', 'packages/brain/src/__tests__/execution-strategy-session-kr-link.test.js',
    '--file', 'packages/brain/src/__tests__/integration/central-toonflow-shipping-policy.pg.integration.test.js']);
});

test('建议失败回执的独立 PG 回归文件存在且进入 PR 集成入口', () => {
  const file = 'src/__tests__/integration/suggestion-plan-callback.pg.integration.test.js';
  assert.ok(selected().args.includes(file));
  const target = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/brain', file);
  assert.ok(existsSync(target) && lstatSync(target).isFile());
});

test('测试数据库地址不能使用连接参数覆盖主机或搜索路径', () => {
  for (const suffix of ['?host=remote', '?options=-c%20search_path%3Dpublic', '#fragment', '?']) {
    assert.throws(() => validateTestDatabaseUrl(`postgresql://ci@localhost/cecelia_scratch${suffix}`));
  }
  assert.throws(() => validateTestDatabaseUrl('postgresql://remote/cecelia_scratch'));
  assert.equal(validateTestDatabaseUrl('postgresql://ci@127.0.0.1/cecelia_scratch'), 'postgresql://ci@127.0.0.1/cecelia_scratch');
});

test('只有指定的 CI 集成步骤才显式接收测试数据库地址', async () => {
  const { runSteps } = await import('../run-basic-check.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'ci-pg-env-'));
  try {
    const output = join(directory, 'env.json');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(output)},JSON.stringify({url:process.env.TEST_DATABASE_URL||null}))`;
    const step = {command:process.execPath,args:['-e',script],ciScratchDatabase:true};
    assert.equal(runSteps([step], {env:{...process.env,CI:'true',POSTGRES_INTEGRATION:'1',DATABASE_URL:'postgresql://127.0.0.1/ci_scratch'},stdio:'pipe'}), 0);
    assert.equal(JSON.parse(readFileSync(output,'utf8')).url,'postgresql://127.0.0.1/ci_scratch');
    const localEnv = {...process.env, CI:'false', DATABASE_URL:'postgresql://127.0.0.1/ci_scratch'};
    delete localEnv.TEST_DATABASE_URL;
    assert.equal(runSteps([step], {env:localEnv,stdio:'pipe'}), 0);
    assert.equal(JSON.parse(readFileSync(output,'utf8')).url,null);
  } finally { rmSync(directory,{recursive:true,force:true}); }
});

test('无 PR 交付 PG 回归从实际 PR 集成入口静态引入，删除或缺文件必须失败', () => {
  selected();
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/brain/src/__tests__/integration');
  const entry = readFileSync(join(dir, 'workflow-common-terminal.pg.integration.test.js'), 'utf8');
  const requiredImports = ['./project-progress-no-pr.pg.integration.test.js', './metrics-pr-merged-no-pr.pg.integration.test.js', './postdeploy-snapshot.pg.integration.test.js', './coding-pathway-completion.pg.integration.test.js', './retired-auto-qiumi-lock.pg.integration.test.js', './retired-auto-sweeper-race.pg.integration.test.js'];
  const check = (text, exists) => {
    const imports = parse(text, { ecmaVersion: 'latest', sourceType: 'module' }).body
      .filter(node => node.type === 'ImportDeclaration').map(node => node.source.value);
    for (const file of requiredImports) {
      assert.equal(imports.filter(value => value === file).length, 1, `缺少唯一静态导入 ${file}`);
      assert.ok(exists(join(dir, file)), `PG 回归文件不存在 ${file}`);
    }
  };
  const isFile = path => existsSync(path) && lstatSync(path).isFile();
  check(entry, isFile);
  for (const file of requiredImports) {
    assert.throws(() => check(entry.replace(`import '${file}';`, ''), isFile));
    assert.throws(() => check(entry, path => path !== join(dir, file) && isFile(path)));
  }
});

test('真实PG命令非零必须传播失败且阻止后续操作', () => {
  const step = selected();
  const directory = mkdtempSync(join(tmpdir(), 'ci-current-pg-gate-'));
  const argv = join(directory, 'argv.json'), marker = join(directory, 'must-not-run');
  try {
    writeFileSync(join(directory, 'npx'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(argv)},JSON.stringify(process.argv.slice(2)));process.exit(23);\n`, {mode:0o755});
    const runner = new URL('../run-basic-check.mjs', import.meta.url).href;
    const after = {command:process.execPath,args:['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran')`]};
    const source = `import {runSteps} from ${JSON.stringify(runner)};process.exitCode=runSteps(${JSON.stringify([step, after])},{stdio:'pipe'});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      encoding:'utf8', env:{...process.env,PATH:`${directory}:${process.env.PATH}`},
    });
    assert.equal(result.status, 23, result.stdout+result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(argv,'utf8')), step.args);
    assert.equal(existsSync(marker), false);
  } finally { rmSync(directory, {recursive:true,force:true}); }
});
