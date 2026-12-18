import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWithTestBrain } from '../../with-test-brain.mjs';

async function reservePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return String(port);
}

test('真实 Brain 服务入口执行 Agents API 的鉴权和输入校验', { timeout: 45_000 }, async () => {
  const smoke = fileURLToPath(new URL('../../../../../scripts/smoke/brain-openai-agents-auth-smoke.mjs',
    import.meta.url));
  const code = await runWithTestBrain([process.execPath, smoke], {
    env: {
      PATH: process.env.PATH,
      BRAIN_TEST_PORT: await reservePort(),
      CECELIA_INTERNAL_TOKEN: randomBytes(24).toString('hex'),
      OPENAI_AGENTS_API_KEY: '',
      DB_HOST: '127.0.0.1',
      DB_PORT: '1',
      DB_CONN_TIMEOUT_MS: '500',
    },
    startupTimeoutMs: 25_000,
    timeoutMs: 10_000,
  });
  assert.equal(code, 0);
});
