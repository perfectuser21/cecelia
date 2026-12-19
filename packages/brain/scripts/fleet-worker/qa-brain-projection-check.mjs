// 本地发行前对照。两个 Git 快照运行同一输入，只替代数据库和 Notion 网络。
import assert from 'node:assert/strict';
import {runOpsNotionPush} from '/workspace/packages/brain/src/notion-push-sync.js';

const tasksDb = 'd5bc40c2-ba63-82ef-965a-8153b7ad81a0';
const readText = field => field.rich_text.map(part => part.text.content).join('');

function database(row) {
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM notion_projection_map')) {
        return {rows: [{notion_db_id: params?.[0] === 'task_runs' ? 'runs' : tasksDb}]};
      }
      if (sql.includes('FROM task_runs r')) return {rows: [structuredClone(row)]};
      if (sql.includes('pg_try_advisory_lock')) return {rows: [{locked: true}]};
      if (sql.startsWith('SELECT id FROM')) return {rows: [{id: row.id}]};
      return {rows: []};
    },
    async connect() { return {query: pool.query, release() {}}; },
  };
  return pool;
}

function notion() {
  const pages = [], blocks = [], unexpected = [];
  let reads = 0;
  async function request(url, {method, body}) {
    const route = new URL(url).pathname.slice('/v1'.length);
    const data = body ? JSON.parse(body) : {};
    if (route === '/databases/runs') return Response.json({properties: data.properties ?? {}});
    if (route === '/pages' && method === 'POST') {
      pages.push(data);
      return Response.json({id: 'run-page'});
    }
    if (route === '/blocks/run-page/children' && method === 'PATCH') {
      blocks.push(...data.children.map(block => ({...block, id: 'child'})));
      return Response.json({results: blocks});
    }
    if (route === '/blocks/run-page/children' && method === 'GET') {
      return Response.json({results: blocks, has_more: false});
    }
    if (route === '/blocks/child/children' && method === 'GET') {
      reads++;
      return Response.json({results: blocks[0].toggle.children, has_more: false});
    }
    unexpected.push({method, route});
    throw Error('未定义的 Notion 请求');
  }
  return {request, read() {
    assert.deepEqual(unexpected, []);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].parent.database_id, 'runs');
    assert.equal(blocks.length, 1);
    assert.ok(reads > 0, '正文没有被读回');
    return {props: pages[0].properties, paragraphs: blocks[0].toggle.children.map(b => readText(b.paragraph))};
  }};
}

async function observe(status, page) {
  const success = status === 'success';
  const task_id = 'task-' + status, run_id = 'run-' + status;
  const result = {task_id, run_id, business_pass: success, receipts: [],
    ...(success ? {status: 'completed', outputs: {report: 'verified-output'}} :
      {status: 'needs_review', reason: 'manual-review'})};
  const row = {id: 'row-' + status, task_id, run_id, status, started_at: '2026-12-11T08:00:00Z',
    result: {foundation_result: result}, context: {source: 'commander-foundation', workflow_key: 'flow'},
    task_tenant_id: 'tenant', task_payload: {tenant_id: 'tenant', workflow_key: 'flow',
      source: 'notion_foundation', commander_protocol: 'commander-foundation-v1',
      foundation_request: {source_id: 'foundation:notion:' + page}, notion_page_id: page}};
  const target = notion();
  globalThis.fetch = target.request;
  await runOpsNotionPush(database(row));
  const {props, paragraphs} = target.read();
  assert.equal(props.Status.select.name, status);
  assert.equal(readText(props.TaskId), task_id);
  assert.equal(readText(props.RunId), run_id);
  const linked = props.Task !== undefined;
  if (linked) assert.deepEqual(props.Task.relation, [{id: page}]);
  const marker = paragraphs.indexOf('执行结果：');
  if (marker >= 0) {
    const value = JSON.parse(paragraphs.slice(marker + 1).join(''));
    assert.equal(value.status, result.status);
    if (success) assert.deepEqual(value.outputs, result.outputs);
    else assert.equal(value.summary, result.reason);
  }
  return {status, linked, body: marker >= 0};
}

process.env.NOTION_API_KEY = 'offline-fixture';
const observations = [
  await observe('success', '11111111-1111-4111-8111-111111111111'),
  await observe('failed', '22222222-2222-4222-8222-222222222222'),
];
process.stdout.write('QA_PROJECTION=' + JSON.stringify(observations) + '\n');
