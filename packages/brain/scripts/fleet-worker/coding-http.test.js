import { createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createFleetWorkerServer } = require('./fleet-worker.cjs');

const token = 'isolated-coding-ingress-fixture-token';
const primary = 'us-mac-m4';

async function withServer(options, exercise) {
  const server = createFleetWorkerServer({ attemptToken: token, machineId: primary, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await exercise((body, bearer = token, route = '/coding/runs/start') => fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    }));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

const request = () => ({
  task_id: randomUUID(), run_id: randomUUID(), request_nonce: randomUUID(),
  machine_id: primary, repo: 'perfectuser21/cecelia', branch: 'cp-coding-fixture', account_id: 'team1',
});

describe('独立验收经受管主工作机入口', () => {
  const pin = () => ({ task_id: randomUUID(), repo: 'perfectuser21/cecelia', pr: 7081,
    base: 'a'.repeat(40), head: 'b'.repeat(40) });
  it('未认证、自填指令和非主工作机均不能请求 QA', async () => {
    const potetoQaRunner = vi.fn(async () => true);
    const identity = pin();
    await withServer({ potetoQaRunner }, async call => {
      expect((await call(identity, null, '/coding/qa')).status).toBe(401);
      expect((await call({ ...identity, command: 'developer supplied' }, token, '/coding/qa')).status).toBe(400);
      expect(potetoQaRunner).not.toHaveBeenCalled();
      const response = await call(identity, token, '/coding/qa');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'recorded', ...identity });
    });
    for (const options of [{}, { potetoQaRunner, machineId: 'xian-mac-m4' }]) {
      await withServer(options, async call => expect((await call(identity, token, '/coding/qa')).status).toBe(503));
    }
    expect(potetoQaRunner.mock.calls).toEqual([[identity]]);
  });
});

describe('编码派单经现有 Fleet Worker 认证入口', () => {
  it('认证、主工作机、仓库和分支均通过后才调用编码 Runner，回签完整身份', async () => {
    const codingRunner = { start: vi.fn(async () => ({ status: 'accepted' })) };
    await withServer({ codingRunner }, async call => {
      const identity = request();
      expect((await call(identity, null)).status).toBe(401);
      expect((await call(identity, 'invalid')).status).toBe(401);
      expect((await call({ ...identity, machine_id: 'xian-mac-m4' })).status).toBe(400);
      expect((await call({ ...identity, repo: 'unknown/repo' })).status).toBe(400);
      expect((await call({ ...identity, branch: 'cp-../../fixture' })).status).toBe(400);
      expect((await call({ ...identity, command: 'ignored argument fixture' })).status).toBe(400);
      expect(codingRunner.start).not.toHaveBeenCalled();
      const response = await call(identity);
      expect(response.status).toBe(202);
      const { receipt, signature } = await response.json();
      expect(receipt).toEqual({ schema_version: 'fleet-coding-start/v1', ...identity, status: 'accepted' });
      expect(signature).toBe(createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex'));
      expect(codingRunner.start.mock.calls).toEqual([[identity]]);
    });
  });

  it('手机宿主与未配置的主工作机无法启动编码', async () => {
    const codingRunner = { start: vi.fn(async () => ({ status: 'accepted' })) };
    await withServer({ machineId: 'xian-mac-m4', codingRunner }, async call => {
      expect((await call(request())).status).toBe(503);
    });
    await withServer({}, async call => {
      expect((await call(request())).status).toBe(503);
    });
    expect(codingRunner.start).not.toHaveBeenCalled();
  });

  it('Runner 拒绝或缺少启动确认时不会回签成功', async () => {
    const codingRunner = { start: vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('worker_draining'), { statusCode: 429 }))
      .mockResolvedValueOnce({ status: 'unconfirmed' }) };
    await withServer({ codingRunner }, async call => {
      const busy = await call(request());
      expect(busy.status).toBe(429);
      expect(await busy.json()).toEqual({ error: 'worker_draining' });
      const unconfirmed = await call(request());
      expect(unconfirmed.status).toBe(409);
      expect(await unconfirmed.json()).toEqual({ error: 'coding_start_unconfirmed' });
    });
  });
});
