const assert = require('node:assert/strict');

(async () => {
  const { runOpenAIAgent } = await import(process.cwd() + '/packages/brain/src/lib/openai-agents-client.js');
  for (const cancelOk of [true, false]) {
    const calls = [];
    let cancelled = false;
    const fetchImpl = async (url, init) => {
      calls.push(init.method + ' ' + url);
      if (url.endsWith('/sessions') && init.method === 'POST') {
        return new Response(new ReadableStream({ start(controller) {
          for (const event of [
            { type: 'agent.session.created', session: { id: 'sess_fixture' } },
            { type: 'agent.session.turn.created', session_id: 'sess_fixture', turn: { id: 'turn_fixture', subagent_id: null } },
          ]) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
          init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
        } }), { status: 201 });
      }
      if (url.endsWith('/events') && init.method === 'POST') {
        assert.deepEqual(JSON.parse(init.body), { events: [{ type: 'agent.session.input.cancel' }] });
        cancelled = cancelOk;
        return new Response(null, { status: cancelOk ? 202 : 500 });
      }
      if (url.endsWith('/turns/turn_fixture') && init.method === 'GET') {
        return Response.json({ id: 'turn_fixture', session_id: 'sess_fixture', subagent_id: null, status: 'cancelled' });
      }
      if (url.endsWith('/sess_fixture') && init.method === 'DELETE') {
        return cancelled ? Response.json({ id: 'sess_fixture', object: 'agent.session.deleted', deleted: true })
          : new Response(null, { status: 409 });
      }
      throw Error('unexpected_fixture_request');
    };
    const hold = setTimeout(() => {}, 2000);
    try {
      await assert.rejects(runOpenAIAgent({ apiKey: 'fixture', model: 'fixture', prompt: 'fixture', timeoutMs: 30, fetchImpl }),
        e => e.code === 'AGENTS_TIMEOUT' && e.cleanupStatus === (cancelOk ? 'deleted' : 'unconfirmed'));
    } finally { clearTimeout(hold); }
    assert.equal(calls.some(call => call.endsWith('/events')), true);
    assert.equal(calls.some(call => call.startsWith('DELETE ')), cancelOk);
    if (cancelOk) assert.equal(calls.some(call => call.endsWith('/turns/turn_fixture')), true);
  }
  console.log('timeout_contract_ok');
})().catch(() => { console.error('timeout_contract_failed'); process.exitCode = 1; });
