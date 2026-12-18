import assert from 'node:assert/strict';

const origin = process.env.BRAIN_URL;
const token = process.env.CECELIA_INTERNAL_TOKEN?.trim();

assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u, '要求隔离 Brain 的回环地址');
assert.ok(token, '要求隔离 Brain 的内部令牌');

const endpoint = new URL('/api/brain/llm-service/agents/run', origin);
const prompt = 'Check Agents API request validation';

async function expectError({ label, credentials, body, status, code }) {
  const headers = { 'Content-Type': 'application/json' };
  if (credentials) headers.Authorization = 'Bearer ' + credentials;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt, ...body }),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, status, label);
  const receipt = await response.json();
  assert.equal(receipt.success, false, label);
  assert.equal(receipt.error?.code, code, label);
}

await expectError({ label: '未提供内部令牌', status: 401, code: 'UNAUTHORIZED' });
await expectError({ label: '配置了内部令牌但未配置项目密钥', credentials: token,
  status: 503, code: 'AGENTS_NOT_CONFIGURED' });
for (const field of ['apiKey', 'model', 'environment', 'tools']) {
  await expectError({ label: '不允许由调用方指定 ' + field, credentials: token,
    body: { [field]: 'fixture' }, status: 400, code: 'AGENTS_INVALID_INPUT' });
}
console.log(JSON.stringify({ unauthenticated: 401, missing_project_key: 503, caller_overrides: 400 }));
