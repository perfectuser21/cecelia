import { createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { inspectCodingLaunch, submitCodingLaunch } from './coding-worker.js';

const require = createRequire(import.meta.url);
const { createFleetWorkerServer } = require('../../scripts/fleet-worker/fleet-worker.cjs');
const token = 'local-coding-transport-fixture-32-chars';
const machine = 'us-mac-m4';
const payload = () => ({
  task_id: randomUUID(), run_id: randomUUID(), request_nonce: randomUUID(), machine_id: machine,
  repo: 'perfectuser21/cecelia', account_id: 'team1', branch: 'cp-coding-fixture',
});

describe('Brain 校验编码启动回执', () => {
  it('通过真实 HTTP 复用 Fleet 认证，读回精确的签名身份', async () => {
    const codingRunner = {
      start: vi.fn(async () => ({ status: 'accepted' })),
      inspect: vi.fn(async () => ({ status: 'exited', exit_code:0, signal:null })),
    };
    const server = createFleetWorkerServer({ machineId: machine, attemptToken: token, codingRunner });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const identity = payload();
      const endpoint = `http://127.0.0.1:${server.address().port}`;
      const result = await submitCodingLaunch({ endpoint, identity, token });
      expect(result).toMatchObject({ ...identity, status: 'accepted' });
      expect(codingRunner.start.mock.calls).toEqual([[identity]]);
      const lookup = {...identity, request_nonce:randomUUID()};
      const observed = await inspectCodingLaunch({ endpoint, identity:lookup, token });
      expect(observed).toMatchObject({...lookup, schema_version:'fleet-coding-inspect/v1', status:'exited', exit_code:0});
      expect(codingRunner.inspect.mock.calls).toEqual([[lookup]]);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it.each(['other_run', 'wrong_signature', 'unknown_status'])('拒绝不可采信的 202 回执（%s）', async mode => {
    const identity = payload();
    const receipt = {
      schema_version: 'fleet-coding-start/v1', ...identity,
      ...(mode === 'other_run' ? { run_id: randomUUID() } : {}),
      status: mode === 'unknown_status' ? 'unknown' : 'accepted',
    };
    const signature = mode === 'wrong_signature' ? 'a'.repeat(64)
      : createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex');
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ receipt, signature }), { status: 202 }));
    await expect(submitCodingLaunch({endpoint:'https://worker.fixture', identity, token, fetchFn}))
      .rejects.toMatchObject({ message: 'coding_worker_receipt_unconfirmed', dispatchUncertain: true });
    expect(fetchFn.mock.calls[0][1].redirect).toBe('error');
  });

  it('明确拒绝可以回队，传输中断或服务器错误保留同次启动待核对', async () => {
    const launch = fetchFn => submitCodingLaunch({ endpoint: 'https://worker.fixture', identity: payload(), token, fetchFn });
    await expect(launch(async () => new Response(JSON.stringify({ error: 'coding_runner_unavailable' }), { status: 503 }))).rejects.toMatchObject({
      message: 'coding_worker_unavailable', dispatchUncertain: false,
    });
    await expect(launch(async () => new Response(null, { status: 500 }))).rejects.toMatchObject({ dispatchUncertain: true });
    await expect(launch(async () => { throw Error('fixture_disconnect'); })).rejects.toMatchObject({ dispatchUncertain: true });
  });
});
