import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createLiveAgentsUpstream } from './poteto-qa-live-agents-upstream.mjs';

const challenge = 'BRAIN_AGENT_' + 'a'.repeat(48);
const prompt = 'Respond with exactly this text and nothing else: ' + challenge;
const url = 'https://api.openai.com/v1/agents/sessions';
const model = 'test-model';
const body = { agent: { model }, environment: { type: 'none' }, input: prompt, stream: true };
const sha = value => createHash('sha256').update(value).digest('hex');

function fixture(result = { text: challenge, sessionId: 'sess_test', cleanupStatus: 'deleted' }) {
  const runAgent = vi.fn(async () => result);
  const upstream = createLiveAgentsUpstream({ model, runAgent })({ challenge, prompt });
  const post = (payload = body) => upstream.request(url, { method: 'POST', body: JSON.stringify(payload) });
  return { upstream, runAgent, post };
}

it('调用一次可信上游，核对同一会话的清理请求后返回证据', async () => {
  const { upstream, runAgent, post } = fixture();
  const created = await post();
  expect(created.status).toBe(200);
  expect(await created.text()).toContain(challenge);
  expect(runAgent).toHaveBeenCalledOnce();
  expect(runAgent).toHaveBeenCalledWith({ model, prompt, timeoutMs: 100_000 });
  expect(() => upstream.read()).toThrow('observation_unavailable');
  expect((await upstream.request(url + '/sess_test', { method: 'DELETE' })).status).toBe(204);
  expect(upstream.read()).toEqual({ response_sha256: sha(challenge), session_id_sha256: sha('sess_test'), cleanup_status: 'deleted' });
  expect((await post()).status).toBe(403);
  expect((await upstream.request(url + '/sess_test', { method: 'DELETE' })).status).toBe(403);
  upstream.close();
});

it('拒绝任意目标、工具和修改过的请求，且不会调用可信上游', async () => {
  const { upstream, post, runAgent } = fixture();
  expect((await upstream.request('https://localhost/', { method: 'POST' })).status).toBe(403);
  expect((await post({ ...body, tools: [] })).status).toBe(403);
  expect((await post({ ...body, input: 'anything else' })).status).toBe(403);
  expect((await upstream.request(url + '/sess_test', { method: 'DELETE' })).status).toBe(403);
  expect(runAgent).not.toHaveBeenCalled();
});

it('上游清理未获确认时不能生成证据', async () => {
  const { upstream, post } = fixture({ text: challenge, sessionId: 'sess_test', cleanupStatus: 'unconfirmed' });
  expect((await post()).status).toBe(502);
  expect((await upstream.request(url + '/sess_test', { method: 'DELETE' })).status).toBe(403);
  expect(() => upstream.read()).toThrow('observation_unavailable');
});
