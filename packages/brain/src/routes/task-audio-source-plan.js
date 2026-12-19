import { transaction } from '../execution-directory/store.js';
import {
  assertAudioPlanCaller, evaluateAudioPlan, isAudioPlanFailure, readAudioPlanCaller,
} from '../lib/audio-source-plan-authority.js';
import { readCanvasRoute } from '../lib/canvas-batch-source.js';

export function registerAudioPlanEvaluationRoute(router, pool) {
  router.post('/:id/plan-evaluate', async (req, res) => {
    try {
      const caller = readAudioPlanCaller(req);
      assertAudioPlanCaller(caller);
      const result = await transaction(pool, async db => {
        const locked = await db.query('SELECT id FROM tasks WHERE id=$1 FOR SHARE', [req.params.id]);
        if (!locked.rowCount) return null;
        return evaluateAudioPlan(db, req.params.id, await readCanvasRoute(db, req.params.id), req.body, caller);
      });
      if (!result) return res.status(404).json({ error: 'Task not found' });
      return res.json(result);
    } catch (error) {
      if (isAudioPlanFailure(error)) return res.status(error.status).json({ error: error.code });
      if (error.code === '22P02') return res.status(400).json({ error: 'Invalid task id' });
      return res.status(500).json({ error: 'Failed to evaluate audio source plan' });
    }
  });
}
