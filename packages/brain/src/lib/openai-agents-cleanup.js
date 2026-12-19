import { setTimeout as delay } from 'node:timers/promises';

const SESSION_URL = 'https://api.openai.com/v1/agents/sessions';
const TERMINAL_TURNS = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE_TURNS = new Set(['queued', 'in_progress', 'waiting']);
export const AGENTS_CLEANUP_BUDGET_MS = 20_000;

// Cleanup has its own bounded signal: the request's signal is already aborted on timeout.
export async function cleanupAgentSession(fetchImpl, headers, sessionId, turnId, cancelActive, timeoutMs = AGENTS_CLEANUP_BUDGET_MS) {
  const signal = AbortSignal.timeout(timeoutMs);
  const request = (url, method, body) => fetchImpl(url, {
    method, headers, redirect: 'error', signal, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const root = `${SESSION_URL}/${sessionId}`;
  try {
    if (cancelActive) {
      const cancel = await request(`${root}/events`, 'POST', { events: [{ type: 'agent.session.input.cancel' }] });
      void cancel.body?.cancel().catch(() => {});
      if (!cancel.ok) return 'unconfirmed';
      // A timeout can arrive after session creation but before the root turn event.
      while (!turnId) {
        const response = await request(`${root}/turns?limit=100`, 'GET');
        if (!response.ok) return 'unconfirmed';
        const list = await response.json();
        if (!Array.isArray(list?.data) || list.has_more !== false) return 'unconfirmed';
        const roots = list.data.filter(item => item?.subagent_id === null);
        if (roots.length > 1 || roots.some(item => item.session_id !== sessionId)) return 'unconfirmed';
        if (roots.length === 1) {
          if (typeof roots[0].id !== 'string' || !roots[0].id) return 'unconfirmed';
          turnId = roots[0].id;
        } else await delay(100, undefined, { signal });
      }
      if (typeof turnId !== 'string' || turnId.length > 1024 || turnId === '.' || turnId === '..') return 'unconfirmed';
      for (;;) {
        const response = await request(`${root}/turns/${encodeURIComponent(turnId)}`, 'GET');
        if (!response.ok) return 'unconfirmed';
        const turn = await response.json();
        if (turn?.id !== turnId || turn.session_id !== sessionId || turn.subagent_id !== null) return 'unconfirmed';
        if (TERMINAL_TURNS.has(turn.status)) break;
        if (!ACTIVE_TURNS.has(turn.status)) return 'unconfirmed';
        await delay(100, undefined, { signal });
      }
    }
    for (;;) {
      const response = await request(root, 'DELETE');
      if (response.status === 409 && cancelActive) {
        void response.body?.cancel().catch(() => {});
        await delay(100, undefined, { signal });
        continue;
      }
      if (!response.ok) return 'unconfirmed';
      const deleted = await response.json();
      return deleted?.id === sessionId && deleted.object === 'agent.session.deleted' && deleted.deleted === true
        ? 'deleted' : 'unconfirmed';
    }
  } catch {
    return 'unconfirmed';
  }
}
