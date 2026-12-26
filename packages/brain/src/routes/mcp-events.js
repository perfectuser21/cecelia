import { Router } from 'express';
import { createMcpEventService } from '../lib/mcp-events.js';
import { mcpEventsReady } from '../mcp-event-startup.js';

export function createMcpEventsRouter({ pool, service = createMcpEventService({ pool }) }) {
  const router = Router();
  router.get('/readiness', (req, res) => {
    if (!process.env.CECELIA_INTERNAL_TOKEN || req.get('X-Internal-Token') !== process.env.CECELIA_INTERNAL_TOKEN) return res.sendStatus(401);
    return res.json({ ready: mcpEventsReady() });
  });
  router.post('/', async (req, res) => {
    if (!process.env.CECELIA_INTERNAL_TOKEN || req.get('X-Internal-Token') !== process.env.CECELIA_INTERNAL_TOKEN) return res.sendStatus(401);
    if (!mcpEventsReady()) return res.status(503).json({ error: 'mcp_events_not_ready' });
    try {
      const input = req.body ?? {};
      if (input.method === 'events/list') return res.json(service.list(input));
      if (input.method === 'events/subscribe') return res.json(await service.subscribe({ ...input.params, principal: input.principal, area_id: input.area_id }));
      if (input.method === 'events/unsubscribe') return res.json(await service.unsubscribe({ ...input.params, principal: input.principal, area_id: input.area_id }));
      return res.status(400).json({ error: 'event_method_invalid' });
    } catch (error) {
      return res.status(error.status ?? 400).json({ error: error.message, code: error.code });
    }
  });
  router.post('/record-result', async (req, res) => {
    if (!process.env.CECELIA_INTERNAL_TOKEN || req.get('X-Internal-Token') !== process.env.CECELIA_INTERNAL_TOKEN) return res.sendStatus(401);
    try { return res.json(await service.recordReadableResult(req.body)); }
    catch (error) { return res.status(error.status ?? 400).json({ error: error.message }); }
  });
  return router;
}
