import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = process.env.OPC_OBJECTS_TEST_SCRIPT || fileURLToPath(new URL('../opc-objects.mjs', import.meta.url));
const credentials = { FEISHU_APP_ID: 'fixture-app', FEISHU_APP_SECRET: 'fixture-secret' };

function run({ args = ['list', '--inspection-summary'], env = credentials, failure, items = [
  { record_id: 'fixture-record', fields: { 标题: 'fixture', 状态: '进行中' } },
] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'opc-config-test-'));
  const preload = join(dir, 'fake-io.mjs');
  writeFileSync(preload, `import fs from 'node:fs';
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  if (String(path).endsWith('.json')) process.exit(90);
  return read(path, ...args);
};
const failure = ${JSON.stringify(failure)};
globalThis.fetch = async (url, options) => {
  if (failure === 'no-network') process.exit(91);
  if (failure === 'network') throw new Error('fixture-secret');
  const reply = data => ({ ok: true, json: async () => data });
  if (url.includes('/auth/')) {
    const body = JSON.parse(options.body);
    if (options.method !== 'POST' || body.app_id !== 'fixture-app' || body.app_secret !== 'fixture-secret') process.exit(92);
    if (failure === 'auth') return reply({code: 1, msg: 'fixture-secret'});
    if (failure === 'missing-token') return reply({code: 0});
    return reply({code: 0, tenant_access_token: 'fixture-token'});
  }
  if (options.headers.Authorization !== 'Bearer fixture-token') process.exit(93);
  if (failure === 'table') return reply({code: 1, msg: 'fixture-token'});
  if ((options.method ?? 'GET') === 'GET') {
    return reply({code: 0, data: {has_more: false, items: ${JSON.stringify(items)}}});
  }
  const fields = JSON.parse(options.body).fields;
  if (options.method === 'PUT' && url.endsWith('/records/rec1') && fields.状态 === '进行中') return reply({code: 0});
  if (options.method === 'POST' && url.endsWith('/records') && fields.标题 === '对象' && fields.下次检查时间 === 42) {
    return reply({code: 0, data: {record: {record_id: 'rec2'}}});
  }
  process.exit(94);
};`);
  try {
    const r = spawnSync(process.execPath, ['--import', preload, script, ...args], {
      env: { HOME: dir, OPENCLAW_CONFIG_PATH: join(dir, 'ignored.json'), ...env }, encoding: 'utf8',
    });
    assert.doesNotMatch(r.stdout + r.stderr, /fixture-secret|fixture-token/);
    assert.ok([0, 1].includes(r.status), 'unexpected I/O, mock exit ' + r.status);
    return { status: r.status, body: JSON.parse(r.stdout) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('inspection uses Feishu environment credentials without reading a gateway config', () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.mode, 'inspection-summary');
  assert.equal(r.body.source_count, 1);
  assert.equal(r.body.truncated, false);
});

for (const key of Object.keys(credentials)) {
  test(key + ' must be present and nonblank before any request', () => {
    for (const value of [undefined, '', '  ']) {
      const r = run({ env: { ...credentials, [key]: value }, failure: 'no-network' });
      assert.equal(r.status, 1);
      assert.equal(r.body.ok, false);
      assert.ok(r.body.error.includes(key));
    }
  });
}

test('authenticated updates and creates preserve record IDs and typed fields', () => {
  const update = run({args: ['update', 'rec1', '状态=进行中']});
  assert.equal(update.status, 0);
  assert.deepEqual(update.body, {ok: true, record_id: 'rec1', updated: ['状态'], error: null});
  const create = run({args: ['create', '标题=对象', '下次检查时间=42']});
  assert.equal(create.status, 0);
  assert.deepEqual(create.body, {ok: true, record_id: 'rec2', created: ['标题', '下次检查时间'], error: null});
});

test('failed requests return errors without leaking credentials or tokens', () => {
  for (const failure of ['network', 'auth', 'missing-token', 'table']) {
    const r = run({failure});
    assert.equal(r.status, 1);
    assert.equal(r.body.ok, false);
  }
  for (const args of [['update', 'rec1', '状态=待办'], ['create', '标题=对象']]) {
    const r = run({args, failure: 'table'});
    assert.equal(r.status, 1);
    assert.equal(r.body.ok, false);
  }
});

const overdue = Array.from({ length: 185 }, (_, i) => ({ record_id: `overdue-${i}`, fields: {标题:`对象${i}`,状态:'待办',下次检查时间:1} }));
test('batch inspection includes every matched record exactly once in batches of at most 50', () => {
  const r = run({ items: overdue, args:['list','--inspection-batches'] });
  assert.equal(r.status, 0);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.mode, 'inspection-batches');
  assert.equal(r.body.source_count, 185);
  assert.equal(r.body.count, 185);
  assert.equal(r.body.batch_count, 4);
  assert.equal(r.body.truncated, false);
  assert.deepEqual(r.body.batches.map(b => b.count), [50,50,50,35]);
  const records = r.body.batches.flatMap(b => b.records);
  assert.deepEqual(records.map(r => r.record_id), overdue.map(r => r.record_id));
  assert.equal(new Set(records.map(r => r.record_id)).size, 185);
});
test('legacy summary still fails instead of truncating over 50 matches', () => {
  const r = run({ items: overdue });
  assert.notEqual(r.status, 0);
  assert.equal(r.body.ok, false);
  assert.match(r.body.error, /185.*50/);
});
test('empty batch inspection explicitly reports zero complete batches', () => {
  const r = run({ items: [], args:['list','--inspection-batches'] });
  assert.equal(r.status, 0);
  assert.equal(r.body.count, 0);
  assert.equal(r.body.batch_count, 0);
  assert.deepEqual(r.body.batches, []);
});
