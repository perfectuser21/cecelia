import { expect, it, vi } from 'vitest';
import { runOpenAIAgent } from './openai-agents-client.js';

const root = 'https://api.openai.com/v1/agents/sessions';
const session = 'sess_timeout';
const turn = 'turn_timeout';
const opts = { apiKey: 'fixture', model: 'fixture', prompt: 'fixture', timeoutMs: 30 };

function timedStream(signal) {
  return new Response(new ReadableStream({ start(controller) {
    for (const event of [
      { type: 'agent.session.created', session: { id: session } },
      { type: 'agent.session.turn.created', session_id: session, turn: { id: turn, subagent_id: null } },
    ]) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
  } }), { status: 201 });
}

it('超时后取消已确认的回合，确认终态并核验删除', async () => {
  let cancelled = false;
  const fetchImpl = vi.fn(async (url, init) => {
    if (url === root && init.method === 'POST') return timedStream(init.signal);
    if (url === `${root}/${session}/events` && init.method === 'POST') {
      expect(init.signal.aborted).toBe(false);
      expect(JSON.parse(init.body)).toEqual({ events: [{ type: 'agent.session.input.cancel' }] });
      cancelled = true;
      return Response.json({}, { status: 202 });
    }
    if (url === `${root}/${session}/turns/${turn}` && init.method === 'GET') {
      return Response.json({ id: turn, session_id: session, subagent_id: null, status: cancelled ? 'cancelled' : 'in_progress' });
    }
    if (url === `${root}/${session}` && init.method === 'DELETE') {
      return cancelled ? Response.json({ id: session, object: 'agent.session.deleted', deleted: true })
        : new Response(null, { status: 409 });
    }
    throw Error('unexpected request');
  });
  const hold = setTimeout(() => {}, 500);
  try {
    await expect(runOpenAIAgent({ ...opts, fetchImpl })).rejects.toMatchObject({
      code: 'AGENTS_TIMEOUT', sessionId: session, cleanupStatus: 'deleted',
    });
  } finally { clearTimeout(hold); }
  expect(fetchImpl.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
    `POST ${root}`, `POST ${root}/${session}/events`, `GET ${root}/${session}/turns/${turn}`, `DELETE ${root}/${session}`,
  ]);
});

it('宿主撤销时取消原回合并确认清理', async () => {
  const owner = new AbortController();
  const fetchImpl = vi.fn(async (url, init) => {
    if (url === root && init.method === 'POST') {
      const response = timedStream(init.signal);
      setTimeout(() => owner.abort(), 5);
      return response;
    }
    if (url === `${root}/${session}/events`) return Response.json({}, {status:202});
    if (url === `${root}/${session}/turns/${turn}`) return Response.json({id:turn,session_id:session,subagent_id:null,status:'cancelled'});
    if (url === `${root}/${session}` && init.method === 'DELETE') return Response.json({id:session,object:'agent.session.deleted',deleted:true});
    throw Error('unexpected request');
  });
  const hold=setTimeout(()=>{},500);
  try {
    await expect(runOpenAIAgent({...opts,timeoutMs:200,signal:owner.signal,fetchImpl})).rejects.toMatchObject({code:'AGENTS_CANCELLED',cleanupStatus:'deleted'});
  } finally {clearTimeout(hold);}
});
