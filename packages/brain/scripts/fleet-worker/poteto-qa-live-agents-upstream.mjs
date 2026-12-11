import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const providerUrl = 'https://api.openai.com/v1/agents/sessions';
const sessionPattern = /^sess_[A-Za-z0-9_-]{1,128}$/u;
const digest = value => createHash('sha256').update(value).digest('hex');
const denied = () => new Response(null, { status: 403 });

function encodeCompletion({ text, sessionId }) {
  const turn = { id: randomUUID(), subagent_id: null };
  const rows = [
    { type: 'agent.session.created', session: { id: sessionId } },
    { type: 'agent.session.turn.created', turn },
    { type: 'agent.session.turn.output_text.done', turn_id: turn.id,
      item_id: randomUUID(), output_index: 0, content_index: 0, text },
    { type: 'agent.session.turn.completed', turn: { ...turn, status: 'completed' } },
  ];
  return rows.map(row => 'data: ' + JSON.stringify({ ...row, session_id: sessionId }) + '\n\n').join('');
}

// runAgent is a protected OpenAI client with separately provided credentials. The candidate transport gets only request.
export function createLiveAgentsUpstream({ model, runAgent }) {
  if (typeof runAgent !== 'function' || typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u.test(model)) {
    throw Error('poteto_qa_live_agents_upstream_config_invalid');
  }

  return ({ challenge, prompt }) => {
    if (typeof challenge !== 'string' || !/^BRAIN_AGENT_[a-f0-9]{48}$/u.test(challenge)
      || prompt !== 'Respond with exactly this text and nothing else: ' + challenge) {
      throw Error('poteto_qa_live_agents_challenge_invalid');
    }
    const payload = { agent: { model }, environment: { type: 'none' }, input: prompt, stream: true };
    let phase = 'awaiting_request';
    let observation;

    return {
      async request(url, { method, body } = {}) {
        if (phase === 'completed' && method === 'DELETE' && url === providerUrl + '/' + observation.sessionId
          && body === undefined) {
          phase = 'cleanup_observed';
          return new Response(null, { status: 204 });
        }
        if (phase !== 'awaiting_request' || method !== 'POST' || url !== providerUrl
          || typeof body !== 'string' || Buffer.byteLength(body) > 4096) return denied();
        let decoded;
        try { decoded = JSON.parse(body); } catch { return denied(); }
        if (!isDeepStrictEqual(decoded, payload)) return denied();

        phase = 'running';
        let result;
        try { result = await runAgent({ model, prompt, timeoutMs: 100_000 }); }
        catch { return new Response(null, { status: 502 }); }
        if (phase !== 'running' || result?.text !== challenge || typeof result.sessionId !== 'string'
          || !sessionPattern.test(result.sessionId) || result.cleanupStatus !== 'deleted') {
          return new Response(null, { status: 502 });
        }
        observation = { text: result.text, sessionId: result.sessionId };
        phase = 'completed';
        return new Response(encodeCompletion(observation), { headers: { 'Content-Type': 'text/event-stream' } });
      },
      read() {
        if (phase !== 'cleanup_observed') throw Error('poteto_qa_live_agents_observation_unavailable');
        return { response_sha256: digest(observation.text), session_id_sha256: digest(observation.sessionId),
          cleanup_status: 'deleted' };
      },
      close() {
        phase = 'closed';
        observation = undefined;
      },
    };
  };
}
