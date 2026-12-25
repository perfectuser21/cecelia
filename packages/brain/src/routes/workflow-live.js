import {Router, json} from 'express';
import {rateLimit} from 'express-rate-limit';
import {internalAuthOrLoopback} from '../middleware/internal-auth.js';
import {readLiveRun, runLiveWorkflow} from '../workflow-live/ledger.js';
import {TASK_MUTATION_RATE_LIMIT_OPTIONS} from './task-mutation-rate-limit.js';

export function createWorkflowLiveRouter(pool) {
  const router = Router();
  router.use(rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS), internalAuthOrLoopback, json({limit:'256kb'}));
  const handle = fn => async (req,res) => {
    if (Object.hasOwn(req.headers,'x-tenant-id') || Object.keys(req.query).length) {
      return res.status(422).json({error:'workflow_live_global_admin_required'});
    }
    try {
      res.json(await fn(req));
    } catch (error) {
      res.status(error.status ?? 500).json({error:error.status ? error.message : 'workflow_live_unavailable'});
    }
  };
  router.post('/runs',handle(req => runLiveWorkflow(pool,req.body)));
  router.get('/runs/:runId',handle(req => readLiveRun(pool,req.params.runId)));
  return router;
}
