import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { runClient } from './adapter.mjs';

const root = mkdtempSync(join(tmpdir(), 'pstack-codex-'));
const cwd = join(root, 'workspace');
process.env.CODEX_HOME = join(root, 'home');
mkdirSync(process.env.CODEX_HOME);
mkdirSync(cwd);
let interrupt,
  requests = 0;
const server = createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/responses') {
    response.writeHead(404).end();
    return;
  }
  request.resume();
  requests++;
  interrupt.abort();
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(
    join(process.env.CODEX_HOME, 'config.toml'),
    `model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
`,
  );
  let threadId;
  for (let iteration = 1; iteration <= 2; iteration++) {
    interrupt = new AbortController();
    const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(60000)]);
    await assert.rejects(
      runClient({
        runtime: 'codex',
        cwd,
        threadId,
        prompt: '只读，不修改文件。',
        signal,
        onThread: (id) => {
          assert.equal(threadId, undefined);
          threadId = id;
        },
      }),
      { name: 'AbortError' },
    );
    assert.ok(threadId);
    assert.equal(requests, iteration);
  }
  console.log('Codex 本地模拟服务已验证原目标中断及同线程恢复', threadId);
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
