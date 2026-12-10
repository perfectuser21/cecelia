import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { authorizeToonflowRecoveryQaWorker } from '../execution-directory/coding-worker.js';
import { createToonflowRecoveryQaService } from '../lib/toonflow-recovery-qa-store.js';
import { validToonflowRecoveryQaActor, validToonflowRecoveryQaWorker } from '../lib/toonflow-recovery-qa-proof.js';
import { assertExternalExecutionAllowed } from '../runtime-safety.js';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';

const validToken = value => typeof value === 'string' && /^[\x21-\x7e]{32,512}$/.test(value);

function tokenMatches(supplied, expected) {
  if (typeof supplied !== 'string' || !supplied.startsWith('Bearer ')) return false;
  const token = Buffer.from(supplied.slice(7));
  const target = Buffer.from(expected);
  return token.length === target.length && timingSafeEqual(token, target);
}

export function createToonflowRecoveryRouter({
  pool, publicKey, env = process.env, makeService = createToonflowRecoveryQaService,
  assertExecutionAllowed = assertExternalExecutionAllowed,
} = {}) {
  const router = Router();
  const limit = rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS);
  const operatorToken = env.TOONFLOW_RECOVERY_OPERATOR_TOKEN;
  const workerToken = env.TOONFLOW_RECOVERY_WORKER_TOKEN;
  const operator = env.TOONFLOW_RECOVERY_OPERATOR_ACTOR;
  const worker = { machine_id: 'us-mac-m4', account_id: 'team6',
    profile_id: 'managed-coding-toonflow-qa', qa_actor: env.TOONFLOW_RECOVERY_QA_ACTOR };
  const existing = [env.CECELIA_INTERNAL_TOKEN, env.TOONFLOW_POTETO_BRAIN_TOKEN, env.KERNEL_FLEET_BRIDGE_TOKEN];
  const enabled = Boolean(publicKey && validToken(operatorToken) && validToken(workerToken) && operatorToken !== workerToken
    && !existing.includes(operatorToken) && !existing.includes(workerToken)
    && validToonflowRecoveryQaActor(operator) && validToonflowRecoveryQaWorker(worker) && operator !== worker.qa_actor);
  const service = enabled ? makeService(pool, {
    operator, worker, publicKey, verifyWorker: pin => authorizeToonflowRecoveryQaWorker(pool, pin),
  }) : null;
  const serve = (method, token) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!service) return res.status(503).json({ status: 'blocked', code: 'TOONFLOW_RECOVERY_QA_UNCONFIGURED' });
    if (!tokenMatches(req.headers.authorization, token)) {
      return res.status(401).json({ status: 'blocked', code: 'TOONFLOW_RECOVERY_QA_AUTH_REQUIRED' });
    }
    try {
      assertExecutionAllowed();
      const result = await service[method](req.body);
      const status = result.status !== 'blocked' ? 200
        : result.code === 'TOONFLOW_RECOVERY_QA_REQUEST_INVALID' ? 400 : 409;
      return res.status(status).json(result);
    } catch {
      return res.status(503).json({ status: 'blocked', code: 'TOONFLOW_RECOVERY_QA_UNAVAILABLE' });
    }
  };
  router.post('/open', limit, serve('open', operatorToken));
  for (const method of ['consume', 'revalidate', 'result']) {
    router.post(`/${method}`, limit, serve(method, workerToken));
  }
  return router;
}
