import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { issueLiveAgentsReceipt } from './poteto-qa-live-agents-issuer.mjs';
import { readLiveAgentsReceipt } from './poteto-qa-live-agents-receipt.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const identity = { repo: 'perfectuser21/cecelia', pr: 7231, task_id: 'ff58558a-6228-75e7-52ac-057f3e4b3d22',
  base, head, qa_run_id: '80d29014-b94f-d30d-9de4-9b0427cd3c52', criterion_sha256: 'c'.repeat(64) };

function fixture({ wrongStatus = false, wrongHead = false, wrongSession = false, badCleanup = false } = {}) {
  const { privateKey } = generateKeyPairSync('ed25519');
  let challenge;
  const read = vi.fn(() => ({
    response_sha256: sha(challenge), session_id_sha256: sha(wrongSession ? 'sess_other' : 'sess_one'),
    cleanup_status: badCleanup ? 'unconfirmed' : 'deleted',
  }));
  const close = vi.fn();
  const beginUpstream = vi.fn(({ challenge: value }) => {
    challenge = value;
    return { read, close };
  });
  const fetchImpl = vi.fn((url, options) => {
    const baseline = url.port === '1111';
    if (url.pathname === '/api/brain/health') {
      return Response.json({ status: 'healthy', git_sha: baseline ? base : wrongHead ? base : head });
    }
    expect(url.pathname).toBe('/api/brain/llm-service/agents/run');
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('error');
    expect(options.headers.Authorization).toBe('Bearer token');
    expect(JSON.parse(options.body).prompt).toMatch(/Respond with exactly this text/);
    if (baseline) return new Response(null, { status: wrongStatus ? 503 : 404 });
    return Response.json({ success: true, data: {
      provider: 'openai-agents-api', text: challenge, session_id: 'sess_one', cleanup_status: 'deleted',
    } });
  });
  return { identity, privateKey, baseOrigin: 'http://127.0.0.1:1111', candidateOrigin: 'http://127.0.0.1:2222',
    candidateRecordedAt: '2026-12-11T00:00:00.000Z', now: () => Date.parse('2026-12-11T00:00:01.000Z'),
    token: 'token', fetchImpl, beginUpstream, close, read, challenge: () => challenge };
}

it('通过实际入口观察的挑战和独立上游记录一致时签发回执', async () => {
  const options = fixture();
  const envelope = await issueLiveAgentsReceipt(options);
  const receipt = readLiveAgentsReceipt(envelope, {
    identity: { ...identity, challenge_sha256: sha(options.challenge()) },
    publicKey: createPublicKey(options.privateKey),
    candidateRecordedAt: options.candidateRecordedAt, now: options.now,
  });
  expect(receipt.candidate_observation.cleanup_status).toBe('deleted');
  expect(options.fetchImpl).toHaveBeenCalledTimes(6);
  expect(options.close).toHaveBeenCalledOnce();
});

it.each([
  { wrongStatus: true }, { wrongHead: true }, { wrongSession: true }, { badCleanup: true },
])('在基线、候选或独立上游不匹配时拒绝签发 %#', async change => {
  const options = fixture(change);
  await expect(issueLiveAgentsReceipt(options)).rejects.toThrow('poteto_qa_live_agents_');
  if (change.wrongSession || change.badCleanup) expect(options.close).toHaveBeenCalledOnce();
});

it('在目标不是受保护回环地址时不发请求', async () => {
  const options = { ...fixture(), candidateOrigin: 'https://example.test' };
  await expect(issueLiveAgentsReceipt(options)).rejects.toThrow('poteto_qa_live_agents_context_invalid');
  expect(options.fetchImpl).not.toHaveBeenCalled();
});

it('经真实回环 HTTP 传输校验同一挑战和会话', async () => {
  const options = fixture();
  const servers = [];
  const start = async (revision, handler) => {
    const server = createServer(async (request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/brain/health') {
        response.end(JSON.stringify({ status: 'healthy', git_sha: revision }));
      } else if (request.headers.authorization === 'Bearer token' && request.method === 'POST') {
        await handler(response);
      } else {
        response.writeHead(401).end();
      }
    });
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  };
  try {
    const baseOrigin = await start(base, response => response.writeHead(404).end('{}'));
    const candidateOrigin = await start(head, response => response.end(JSON.stringify({ success: true, data: {
      provider: 'openai-agents-api', text: options.challenge(), session_id: 'sess_one', cleanup_status: 'deleted',
    }})));
    const signed = await issueLiveAgentsReceipt({ ...options, baseOrigin, candidateOrigin, fetchImpl: fetch });
    expect(signed.signature).toHaveLength(86);
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  }
});
