import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDirectorResult } from '../director-readback.mjs';

const project_id = '11111111-1111-4111-8111-111111111111';
const task_id = '22222222-2222-4222-8222-222222222222';
const receipt_id = '33333333-3333-4333-8333-333333333333';
const mode = 'authorized_automation';
const merge = { pr_number: 42, head_sha: 'a'.repeat(40), merge_sha: 'b'.repeat(40) };
const automation = { ...merge, director_sha: 'c'.repeat(40) };
const args = ['--mode', mode, '--project-id', project_id, '--task-id', task_id, '--pr-number', '42',
  '--head-sha', merge.head_sha, '--merge-sha', merge.merge_sha, '--director-sha', automation.director_sha];
const env = { DIRECTOR_MCP_URL: 'https://director.example.invalid/mcp', DIRECTOR_ACCESS_SESSION: 'test-session' };
const candidate = { task_id, head_sha: merge.head_sha, repo: 'perfectuser21/cecelia',
  pr_number: 42, pr_url: 'https://github.com/perfectuser21/cecelia/pull/42', pr_state: 'OPEN' };
const answer = { task: { id: task_id, project_id }, result: { ship_candidate: candidate, merge },
  delivery: { ...automation, mode }, receipt_id };

function response(data, overrides = {}) {
  const content = [{ type: 'text', text: JSON.stringify(data) }];
  return Response.json({ jsonrpc: '2.0', id: 1, result: { content }, ...overrides });
}

test('授权调用方仅发出一次原项目结果读取，输出仅含核对后的投递信息', async () => {
  const requests = [];
  const receipt = await readDirectorResult(args, env, async (url, options) => {
    requests.push({ url, options });
    return response({ ...answer, read: true, private: '不应输出' });
  });
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(String(url), env.DIRECTOR_MCP_URL);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(new Headers(options.headers).get('cookie'), 'CF_Authorization=test-session');
  assert.deepEqual(JSON.parse(options.body), { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_task_result', arguments: { project_id, task_id, automation } } });
  assert.deepEqual(receipt, { project_id, task_id, ...automation, receipt_id, mode });
});

test('仅透传已知安全拒绝代码，未知内容保持隐藏', async () => {
  for (const code of ['AUTOMATION_NOT_AUTHORIZED', 'AUTOMATION_POLICY_RESTRICTED', 'CANDIDATE_MISMATCH', 'DIRECTOR_VERSION_MISMATCH']) {
    const rpc = { jsonrpc: '2.0', id: 1, result: { isError: true,
      content: [{ type: 'text', text: JSON.stringify({ code, message: '不可信内容 test-session' }) }] } };
    await assert.rejects(readDirectorResult(args, env, async () => Response.json(rpc)),
      error => error.code === code && !error.message.includes('test-session'));
  }
});

test('无授权、原工作区专属、缺少会话或地址异常时不发送请求', async () => {
  let calls = 0;
  const request = () => { calls++; };
  for (const argv of [args.slice(2), args.with(1, 'original_workspace'), args.with(7, '0'),
    args.with(9, 'bad'), args.with(3, ''), [...args, '--mode', mode]]) {
    await assert.rejects(readDirectorResult(argv, env, request));
  }
  for (const extra of [{ DIRECTOR_ACCESS_SESSION: '' }, { DIRECTOR_ACCESS_SESSION: 'invalid; extra=value' },
    { DIRECTOR_MCP_URL: 'http://example.invalid/mcp' }, { DIRECTOR_MCP_URL: 'https://example.invalid/mcp?extra' },
    { DIRECTOR_MCP_URL: 'https://user@example.invalid/mcp' }]) {
    await assert.rejects(readDirectorResult(args, { ...env, ...extra }, request));
  }
  assert.equal(calls, 0);
});

test('拒绝错配、缺项、协议错误与认证失败，不泄露响应内容', async () => {
  for (const invalid of [
    { task: { id: task_id, project_id: task_id } }, { task: { id: project_id, project_id } },
    { result: { ship_candidate: { ...candidate, task_id: project_id }, merge } },
    { result: { ship_candidate: { ...candidate, pr_url: 'https://example.invalid' }, merge } },
    { result: { ship_candidate: candidate, merge: { ...merge, pr_number: 43 } } },
    { result: { ship_candidate: candidate, merge: { ...merge, merge_sha: merge.head_sha } } },
    { delivery: { ...answer.delivery, head_sha: merge.merge_sha } },
    { delivery: { ...answer.delivery, director_sha: merge.head_sha } },
    { delivery: automation }, { receipt_id: null }, { receipt_id: 'invalid' },
    { receipt_id: '00000000-0000-0000-0000-000000000000' },
  ]) {
    await assert.rejects(readDirectorResult(args, env, async () => response({ ...answer, ...invalid })));
  }
  for (const bad of [response(answer, { id: 2 }), response(answer, { error: {} }),
    new Response(env.DIRECTOR_ACCESS_SESSION, { status: 401 }), new Response(env.DIRECTOR_ACCESS_SESSION)]) {
    await assert.rejects(readDirectorResult(args, env, async () => bad),
      error => !String(error).includes(env.DIRECTOR_ACCESS_SESSION));
  }
});
