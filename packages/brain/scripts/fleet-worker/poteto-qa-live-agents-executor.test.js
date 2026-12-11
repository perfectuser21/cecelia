import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { executeLiveAgentsVerification } from './poteto-qa-live-agents-executor.mjs';
import { liveAgentsCriterionDigest } from './poteto-qa-live-agents-probe.mjs';
import { readLiveAgentsReceipt } from './poteto-qa-live-agents-receipt.mjs';

const repo = 'perfectuser21/cecelia';
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const model = 'gpt-test';
const origin = { baseline: 'http://127.0.0.1:1111', candidate: 'http://127.0.0.1:2222' };
const providerUrl = 'https://api.openai.com/v1/agents/sessions';
const sessionId = 'sess_executor_fixture';
const challengePattern = /^Respond with exactly this text and nothing else: (BRAIN_AGENT_[a-f0-9]{48})$/u;
const request = {
  context: {
    repo, pr: 7231, task_id: '3a384836-b48f-436e-a8b1-b4fc89d7b358',
    base, head, qa_run_id: '5e825968-1439-86c3-b309-0ff11f10783a', criterion_sha256: liveAgentsCriterionDigest,
  },
  candidateRecordedAt: '2026-12-11T02:00:00.000Z',
};

function fixture({ badHead = false, skipCleanup = false, cleanupError = false, failStart = false,
  duplicateOrigin = false, badOrigin } = {}) {
  const { privateKey } = generateKeyPairSync('ed25519');
  const stops = { baseline: vi.fn(), candidate: vi.fn() };
  if (cleanupError) stops.baseline.mockRejectedValue(Error('protected cleanup detail'));
  const starts = {};
  const startRevision = vi.fn(options => {
    starts[options.role] = options;
    if (failStart && options.role === 'candidate') throw Error('protected start detail');
    return { origin: options.role === 'candidate' ? badOrigin
      ?? (duplicateOrigin ? origin.baseline : origin.candidate) : origin.baseline,
    revision: badHead && options.role === 'candidate' ? base : options.revision, stop: stops[options.role] };
  });
  const runAgent = vi.fn(({ prompt }) => ({
    text: challengePattern.exec(prompt)[1], sessionId, cleanupStatus: 'deleted',
  }));
  const fetchImpl = vi.fn(async (url, options) => {
    const role = url.origin === origin.baseline ? 'baseline' : 'candidate';
    expect(url.origin).toBe(origin[role]);
    expect(options.redirect).toBe('error');
    if (url.pathname === '/api/brain/health') {
      return Response.json({ status: 'healthy', git_sha: starts[role].revision });
    }
    expect(url.pathname).toBe('/api/brain/llm-service/agents/run');
    expect(options.method).toBe('POST');
    expect(options.headers.Authorization).toBe('Bearer ' + starts[role].token);
    if (role === 'baseline') return new Response(null, { status: 404 });

    const { prompt } = JSON.parse(options.body);
    const { forwardUpstream } = starts.candidate;
    const upstream = await forwardUpstream(providerUrl, {
      method: 'POST', body: JSON.stringify({ agent: { model }, environment: { type: 'none' }, input: prompt, stream: true }),
    });
    if (upstream.status !== 200) return upstream;
    const payload = (await upstream.text()).split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6)));
    const created = payload.find(event => event.type === 'agent.session.created');
    const completion = payload.find(event => event.type === 'agent.session.turn.output_text.done');
    if (!skipCleanup) {
      const cleanup = await forwardUpstream(providerUrl + '/' + created.session_id, { method: 'DELETE' });
      expect(cleanup.status).toBe(204);
    }
    return Response.json({ success: true, data: { provider: 'openai-agents-api',
      text: completion.text, session_id: created.session_id, cleanup_status: 'deleted' } });
  });
  const dependencies = { model, startRevision, runAgent, signingKey: privateKey, fetchImpl,
    now: () => Date.parse('2026-12-11T02:07:00.000Z') };
  return { dependencies, starts, stops };
}

it.each(['2026-12-11T02:00:00.000Z', '2026-12-11T02:00:00.000908+00:00'])(
  '将固定提交的隔离请求与独立上游响应关联，签发后关闭两份服务（%s）', async candidateRecordedAt => {
  const { dependencies, starts, stops } = fixture();
  const result = await executeLiveAgentsVerification({ ...request, candidateRecordedAt }, dependencies);
  const receipt = readLiveAgentsReceipt(result.envelope, {
    identity: { ...request.context, challenge_sha256: result.challengeDigest },
    publicKey: createPublicKey(dependencies.signingKey), candidateRecordedAt,
    now: dependencies.now,
  });

  expect(starts.baseline).toEqual({ role: 'baseline', revision: base, network: 'none', token: expect.any(String) });
  expect(starts.candidate).toEqual({ role: 'candidate', revision: head, network: 'none', model,
    token: starts.baseline.token, forwardUpstream: expect.any(Function) });
  expect(dependencies.runAgent).toHaveBeenCalledOnce();
  expect(dependencies.runAgent).toHaveBeenCalledWith({ model,
    prompt: expect.stringMatching(challengePattern), timeoutMs: 100_000 });
  expect(receipt.upstream_observation.cleanup_status).toBe('deleted');
  expect(stops.baseline).toHaveBeenCalledOnce();
  expect(stops.candidate).toHaveBeenCalledOnce();
  expect((await starts.candidate.forwardUpstream(providerUrl, { method: 'POST', body: '{}' })).status).toBe(403);
  expect(dependencies.runAgent).toHaveBeenCalledOnce();
  expect(JSON.stringify(receipt)).not.toContain(starts.baseline.token);
});

it.each([
  { ...request, without_pin: true },
  { ...request, context: { ...request.context, base: head } },
  { ...request, context: { ...request.context, candidateOrigin: origin.candidate } },
  { ...request, context: { ...request.context, criterion_sha256: 'c'.repeat(64) } },
  { ...request, context: { ...request.context, qa_run_id: request.context.task_id } },
  { ...request, context: { ...request.context, repo: 'perfectuser21/other' } },
  { ...request, candidateRecordedAt: '2026-12-11T02:08:00.000Z' },
])('未满足固定候选或判据约束时拒绝启动 %#', async invalid => {
  const { dependencies } = fixture();
  await expect(executeLiveAgentsVerification(invalid, dependencies)).rejects
    .toThrow('poteto_qa_live_agents_executor_request_invalid');
  expect(dependencies.startRevision).not.toHaveBeenCalled();
  expect(dependencies.runAgent).not.toHaveBeenCalled();
});

it.each([{ badHead: true }, { duplicateOrigin: true }, { badOrigin: 'http://127.0.0.1:65536' },
  { badOrigin: 'https://outside.test' }])('启动身份不符或回环地址无效时拒绝调用并关闭两边 %#', async settings => {
  const { dependencies, stops } = fixture(settings);
  await expect(executeLiveAgentsVerification(request, dependencies)).rejects
    .toThrow('poteto_qa_live_agents_executor_service_invalid');
  expect(dependencies.fetchImpl).not.toHaveBeenCalled();
  expect(stops.baseline).toHaveBeenCalledOnce();
  expect(stops.candidate).toHaveBeenCalledOnce();
});

it('候选启动失败时关闭已启动的基线，并保留固定错误码', async () => {
  const { dependencies, stops } = fixture({ failStart: true });
  await expect(executeLiveAgentsVerification(request, dependencies)).rejects
    .toThrow('poteto_qa_live_agents_executor_start_failed');
  expect(stops.baseline).toHaveBeenCalledOnce();
  expect(stops.candidate).not.toHaveBeenCalled();
});

it('候选声称清理成功但未请求清理时，拒绝签发并关闭两份服务', async () => {
  const { dependencies, stops } = fixture({ skipCleanup: true });
  await expect(executeLiveAgentsVerification(request, dependencies)).rejects
    .toThrow('poteto_qa_live_agents_observation_unavailable');
  expect(stops.baseline).toHaveBeenCalledOnce();
  expect(stops.candidate).toHaveBeenCalledOnce();
});

it('签发完成后仍需确认两份服务都已关闭', async () => {
  const { dependencies, stops } = fixture({ cleanupError: true });
  await expect(executeLiveAgentsVerification(request, dependencies)).rejects
    .toThrow('poteto_qa_live_agents_executor_cleanup_failed');
  expect(stops.baseline).toHaveBeenCalledOnce();
  expect(stops.candidate).toHaveBeenCalledOnce();
});

it('调用异常只返回固定错误码，并关闭两份服务', async () => {
  const { dependencies, stops } = fixture();
  dependencies.fetchImpl.mockRejectedValue(Error('protected upstream detail'));
  await expect(executeLiveAgentsVerification(request, dependencies)).rejects
    .toThrow('poteto_qa_live_agents_executor_issue_failed');
  expect(stops.baseline).toHaveBeenCalledOnce();
  expect(stops.candidate).toHaveBeenCalledOnce();
});
