import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createToonflowRecoveryRouter } from '../toonflow-recovery.js';

const operatorToken = 'o'.repeat(40);
const workerToken = 'w'.repeat(40);
const env = {
  TOONFLOW_RECOVERY_OPERATOR_TOKEN: operatorToken, TOONFLOW_RECOVERY_WORKER_TOKEN: workerToken,
  TOONFLOW_RECOVERY_OPERATOR_ACTOR: 'ops-recovery', TOONFLOW_RECOVERY_QA_ACTOR: 'qa-toonflow',
  CECELIA_INTERNAL_TOKEN: 'i'.repeat(40), TOONFLOW_POTETO_BRAIN_TOKEN: 'p'.repeat(40), KERNEL_FLEET_BRIDGE_TOKEN: 'f'.repeat(40),
};

function fixture(config = env) {
  const methods = { open: vi.fn(async () => ({ status: 'ready' })), consume: vi.fn(async () => ({ status: 'claimed' })),
    revalidate: vi.fn(async () => ({ status: 'current' })), result: vi.fn(async () => ({ status: 'reserved' })) };
  const makeService = vi.fn(() => methods);
  const assertExecutionAllowed = vi.fn();
  const app = express();
  app.use(express.json());
  app.use(createToonflowRecoveryRouter({ env: config, publicKey: 'test-public-key', makeService, assertExecutionAllowed }));
  const call = (path, key) => {
    const result = request(app).post(path).send({});
    return key ? result.set('Authorization', `Bearer ${key}`) : result;
  };
  return { call, methods, makeService, assertExecutionAllowed };
}

describe('Toonflow 受保护恢复独立凭据', () => {
  it('没有完整配置或复用现役令牌时默认关闭', async () => {
    for (const config of [{}, { ...env, TOONFLOW_RECOVERY_WORKER_TOKEN: operatorToken },
      { ...env, TOONFLOW_RECOVERY_WORKER_TOKEN: env.KERNEL_FLEET_BRIDGE_TOKEN }]) {
      const { call, makeService } = fixture(config);
      await call('/open', operatorToken).expect(503);
      expect(makeService).not.toHaveBeenCalled();
    }
  });

  it('operator 只能开许可，Worker 只能消费/复验/呈交，通用或光环 token 均不允许', async () => {
    const f = fixture();
    await f.call('/open').expect(401);
    await f.call('/open', workerToken).expect(401);
    await f.call('/open', env.CECELIA_INTERNAL_TOKEN).expect(401);
    await f.call('/consume', env.TOONFLOW_POTETO_BRAIN_TOKEN).expect(401);
    await f.call('/result', operatorToken).expect(401);
    expect(f.assertExecutionAllowed).not.toHaveBeenCalled();
    await f.call('/open', operatorToken).expect(200, { status: 'ready' });
    await f.call('/consume', workerToken).expect(200, { status: 'claimed' });
    await f.call('/revalidate', workerToken).expect(200, { status: 'current' });
    const result = await f.call('/result', workerToken).expect(200, { status: 'reserved' });
    expect(result.headers['cache-control']).toBe('no-store');
    expect(f.methods.open).toHaveBeenCalledTimes(1);
    expect(f.methods.result).toHaveBeenCalledTimes(1);
  });

  it('真实执行被隔离闸门挡下时，路由无副作用', async () => {
    const f = fixture();
    f.assertExecutionAllowed.mockImplementation(() => { throw Error('isolated'); });
    await f.call('/open', operatorToken).expect(503);
    expect(f.methods.open).not.toHaveBeenCalled();
  });
});
