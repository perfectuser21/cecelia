import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { internalAuthOrLoopback } from '../middleware/internal-auth.js';
import { reconcileAttemptCleanup } from '../orchestrator/attempt-cleanup-reconciliation.js';

export function createAttemptCleanupReconciliationRouter({ pool, transport, authorizedAttemptIds, authorizedAbsenceAttemptIds }) {
  const router = Router();
  const limiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });
  router.post('/reconcile', limiter, internalAuthOrLoopback, async (req, res) => {
    try {
      const result = await reconcileAttemptCleanup({
        pool,
        transport,
        attemptIds: req.body?.attempt_ids,
        machineId: req.body?.machine_id,
        apply: req.body?.apply === true,
        authorizedAttemptIds,
        authorizedAbsenceAttemptIds,
      });
      return res.json({ success: true, ...result });
    } catch (error) {
      const inputError = error instanceof TypeError;
      return res.status(inputError ? 400 : 409).json({
        success: false,
        code: inputError ? 'CLEANUP_RECONCILIATION_INPUT_INVALID' : 'CLEANUP_RECONCILIATION_REJECTED',
        error: error.message,
      });
    }
  });
  return router;
}
