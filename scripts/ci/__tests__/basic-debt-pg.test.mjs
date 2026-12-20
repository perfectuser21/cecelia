import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { privatePgConfig, verifyPrivatePg, assertOwnedDatabase, assertVitestReport, dropOwnedScratch, restoreDump } from '../private-pg-contract.mjs';
import { checked, cleanProcessEnv } from '../private-pg-backend.mjs';
import deep from '../deep-integration.config.mjs';
import brain from '../../../packages/brain/vitest.config.js';
import { privatePgTests } from '../debt-pg.config.mjs';
import privatePg from '../debt-pg.config.mjs';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { readManifest } from '../run-debt-pg.mjs';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const glob = createRequire(import.meta.url)('fast-glob');

const owner = 'ci-debt-0123456789abcdef';
const env = { DB_HOST: '127.0.0.1', DB_PORT: '6543', DB_NAME: 'cecelia_scratch', DB_USER: 'ci', DB_PASSWORD: 'fixture', CECELIA_PRIVATE_PG_OWNER: owner };
test('显式私有PG配置保留密码、不读取默认服务，URL覆盖参数全部拒绝', () => {
  assert.equal(privatePgConfig(env).password, 'fixture');
  for (const query of ['host=outside.invalid', 'port=5432', 'options=-c%20search_path%3Dpublic', 'sslmode=disable']) {
    assert.throws(() => privatePgConfig({ ...env, TEST_DATABASE_URL: `postgresql://ci:fixture@127.0.0.1:6543/cecelia_scratch?${query}` }), /query/i);
  }
  for (const patch of [{ DB_PORT: '5432' }, { DB_HOST: 'outside.invalid' }, { DB_NAME: 'cecelia' }, { CECELIA_PRIVATE_PG_OWNER: '' }]) assert.throws(() => privatePgConfig({ ...env, ...patch }));
  assert.throws(() => privatePgConfig({ ...env, DATABASE_URL: 'postgresql://ci:fixture@127.0.0.1:6544/cecelia_scratch' }), /conflict/i);
});
test('身份与归属均实读，错误实例或非owner不能获得清理资格', async () => {
  const identity = { db: 'cecelia_scratch', host: '127.0.0.1', port: 6543, owner };
  await verifyPrivatePg({ query: async () => ({ rows: [identity] }) }, env);
  for (const field of ['db', 'host', 'port', 'owner']) {
    await assert.rejects(verifyPrivatePg({ query: async () => ({ rows: [{ ...identity, [field]: 'wrong' }] }) }, env));
  }
  assertOwnedDatabase(identity, privatePgConfig(env), owner);
  assert.throws(() => assertOwnedDatabase({ ...identity, owner: 'another-run' }, privatePgConfig(env), owner), /owner/i);
});
test('真实Vitest收据必须全部执行，失败、空集合、skip与todo均不能计绿', () => {
  const pass = { success: true, numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [{ assertionResults: [{ status: 'passed' }, { status: 'passed' }] }] };
  assertVitestReport(pass);
  for (const patch of [{ success: false }, { numTotalTests: 0 }, { numFailedTests: 1 }, { numPendingTests: 1 }, { numTodoTests: 1 }, { testResults: [] }]) assert.throws(() => assertVitestReport({ ...pass, ...patch }));
});
test('非owner禁止DROP；恢复失败必须原样失败而非进入测试', async () => {
  let dropped = false;
  const admin = { query: async () => { dropped = true; } };
  await assert.rejects(dropOwnedScratch(admin, async () => { throw Error('owner mismatch'); }, () => {}), /owner/);
  assert.equal(dropped, false);
  await assert.rejects(dropOwnedScratch(admin, async () => {}, () => { throw Error('container owner mismatch'); }), /owner/);
  assert.equal(dropped, false);
  assert.throws(() => restoreDump(() => {}, Buffer.alloc(0)), /empty/);
  assert.throws(() => restoreDump(() => checked(process.execPath, ['-e', 'process.exit(19)']), Buffer.from('fixture SQL')), /19/);
});
test('子进程环境只含运行所需白名单，不继承模型、通知或数据库URL', () => {
  const env = cleanProcessEnv('/tmp/owned-fixture', '/usr/bin:/bin');
  assert.equal(env.HOME, '/tmp/owned-fixture/home');
  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.deepEqual(Object.keys(env).sort(), ['GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM','GIT_TERMINAL_PROMPT','HOME','LANG','LC_ALL','PATH','TEMP','TMP','TMPDIR','TZ'].sort());
});
test('私有PG自动集合非空，正常Deep不得重复执行私有连接文件', () => {
  const collect = config => glob.sync(config.test.include, { cwd: resolve(root, 'packages/brain'), absolute: true, ignore: config.test.exclude }).map(p => relative(root, p));
  const selected = collect(privatePg), ordinary = collect(deep);
  assert.ok(selected.length >= 35);
  assert.ok(selected.includes('packages/brain/src/__tests__/integration/learning-current-contract.pg.integration.test.js'));
  assert.deepEqual(selected.filter(p => ordinary.includes(p)), []);
});
test('manifest只接收实际普通文件，软链/同名目录/缺失文件必须失败', t => {
  const directory = mkdtempSync(join(tmpdir(), 'debt-pg-manifest-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = readFileSync(join(root, 'scripts/ci/debt-pg-tests.json'));
  const manifest = JSON.parse(source);
  mkdirSync(join(directory, 'scripts/ci'), { recursive: true });
  writeFileSync(join(directory, 'scripts/ci/debt-pg-tests.json'), source);
  for (const row of manifest.tests) {
    const path = join(directory, row.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '// isolated ordinary fixture\n');
  }
  assert.deepEqual(readManifest(directory), manifest);
  const target = join(directory, manifest.tests[0].path);
  rmSync(target);
  assert.throws(() => readManifest(directory), /regular file|ENOENT/);
  mkdirSync(target);
  assert.throws(() => readManifest(directory), /regular file/);
  rmSync(target, { recursive: true });
  const outside = join(directory, 'outside.js');
  writeFileSync(outside, '// symlink target\n');
  symlinkSync(outside, target);
  assert.throws(() => readManifest(directory), /regular file/);
});

test('无消费者systemic旧合同不再选择', () => {
  const rows = readManifest().tests;
  const retired = 'packages/brain/src/__tests__/quarantine-systemic.test.js';
  assert.equal(rows.some(row => row.path === retired), false);
  assert.equal(glob.sync(privatePg.test.include, {cwd: resolve(root, 'packages/brain'),
    absolute: true, ignore: privatePg.test.exclude}).map(file => relative(root, file)).includes(retired), false);
});

test('现役backend与真实strategy callback必须进入私有PG完整迁移跑道',()=>{
 for(const path of ['packages/brain/src/__tests__/blocks.test.js',
 'packages/brain/src/workflows/__tests__/dev-registry.test.js','packages/brain/src/__tests__/execution-strategy-session-kr-link.test.js']) {
  assert.deepEqual(readManifest().tests.find(row=>row.path===path),{path,mode:'full',status:'ready'});
 }
});

test('现役strategy真实回调文件由自动私有PG选中，清债不能靠空集合',()=>{
  const paths=['packages/brain/src/__tests__/execution-strategy-session-kr-link.test.js'];
  const selected=glob.sync(privatePg.test.include,{cwd:resolve(root,'packages/brain'),absolute:true,
    ignore:privatePg.test.exclude}).map(path=>relative(root,path));
  for(const path of paths){
    assert.deepEqual(readManifest().tests.find(row=>row.path===path),{path,mode:'full',status:'ready'});
    assert.equal(selected.filter(file=>file===path).length,1);
  }
});

test('scratch-only integration suites run exactly once in the default private PostgreSQL lane', () => {
  const collect = config => glob.sync(config.test.include, { cwd: resolve(root, 'packages/brain'),
    absolute: true, ignore: config.test.exclude }).map(path => relative(root, path));
  const paths = [
    ['packages/brain/src/__tests__/integration/workspace-exact-file-scope.pg.integration.test.js', 'empty'],
    ['packages/brain/src/__tests__/integration/natural-language-coding-intake.pg.integration.test.js', 'full'],
    ['packages/brain/src/__tests__/integration/workspace-headed-qa-query.pg.integration.test.js', 'empty'],
  ];
  for (const [path, mode] of paths) {
    assert.deepEqual(readManifest().tests.find(row => row.path === path), {path, mode, status: 'ready'});
    assert.equal(collect(privatePg).filter(file => file === path).length, 1);
    for (const config of [brain, deep]) assert.equal(collect(config).includes(path), false);
  }
});

test('two dormant contracts retain private ownership without falling into any default lane', () => {
  const manual = ['rumination-dedup.test.js', 'initiative-orchestration-migration.test.js']
    .map(name => 'packages/brain/src/__tests__/' + name);
  const collect = config => glob.sync(config.test.include, { cwd: resolve(root, 'packages/brain'),
    absolute: true, ignore: config.test.exclude }).map(path => relative(root, path));
  assert.equal(privatePgTests.length, 49);
  assert.equal(collect(privatePg).length, 47);
  for (const file of manual) {
    assert.ok(privatePgTests.includes(file));
    for (const config of [brain, deep, privatePg]) assert.equal(collect(config).includes(file), false);
  }
});

test('real Vitest discovery keeps both explicit contracts out of default unit/deep/private lanes', () => {
  const files = ['rumination-dedup.test.js', 'initiative-orchestration-migration.test.js']
    .map(name => resolve(root, 'packages/brain/src/__tests__', name));
  for (const [config, explicit] of [['packages/brain/vitest.config.js', false],
    ['scripts/ci/deep-integration.config.mjs', false], ['scripts/ci/debt-pg.config.mjs', false],
    ['scripts/ci/debt-pg.config.mjs', true]]) {
    const program = `
      import {createVitest} from './packages/brain/node_modules/vitest/dist/node.js';
      const ctx = await createVitest('test', {root:${JSON.stringify(resolve(root, 'packages/brain'))},
        config:${JSON.stringify(resolve(root, config))}, watch:false, reporters:[]});
      try { console.log('DISCOVERY=' + JSON.stringify((await ctx.globTestSpecifications()).map(spec => spec.moduleId))); }
      finally { await ctx.close(); }
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', program], {
      cwd: root, encoding: 'utf8', timeout: 30000, env: {PATH:process.env.PATH,
        HOME:process.env.HOME, TMPDIR:process.env.TMPDIR, NODE_ENV:'test', CI:'true',
        CECELIA_PRIVATE_PG_EXPLICIT_FILES:explicit ? '1' : '0'} });
    const line = output.split('\n').find(line => line.startsWith('DISCOVERY='));
    assert.ok(line, 'actual Vitest discovery must return a receipt');
    const selected = JSON.parse(line.slice('DISCOVERY='.length));
    for (const file of files) assert.equal(selected.includes(file), explicit, config);
    if (config.endsWith('debt-pg.config.mjs')) assert.equal(selected.length, explicit ? 49 : 47);
  }
});
