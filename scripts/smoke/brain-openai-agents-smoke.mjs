import { createHash, randomBytes } from 'node:crypto';

const [origin, expectedSha, ...extra] = process.argv.slice(2);

async function verify() {
  if (extra.length || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin ?? '')
    || !/^[a-f0-9]{40}$/.test(expectedSha ?? '')) {
    throw new Error('usage: node scripts/smoke/brain-openai-agents-smoke.mjs http://127.0.0.1:<port> <commit>');
  }
  const base = new URL(origin);
  const read = async (path, options = {}) => {
    const response = await fetch(new URL(path, base), {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(options.method === 'POST' ? 130_000 : 10_000),
    });
    if (!response.ok) throw new Error(path + ' returned HTTP ' + response.status);
    return response.json();
  };
  const checkRevision = async () => {
    const health = await read('/api/brain/health');
    if (health.status !== 'healthy' || health.git_sha !== expectedSha) {
      throw new Error('Brain health or commit does not match');
    }
  };

  await checkRevision();
  const challenge = 'BRAIN_AGENT_' + randomBytes(12).toString('hex');
  const headers = { 'Content-Type': 'application/json' };
  const token = process.env.CECELIA_INTERNAL_TOKEN?.trim();
  if (token) headers.Authorization = 'Bearer ' + token;
  const receipt = await read('/api/brain/llm-service/agents/run', {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: 'Respond with exactly this text and nothing else: ' + challenge, timeout_ms: 120_000 }),
  });
  const run = receipt?.data;
  if (!receipt?.success || run?.provider !== 'openai-agents-api'
    || run.text !== challenge || typeof run.session_id !== 'string' || !run.session_id.trim()
    || run.cleanup_status !== 'deleted') {
    throw new Error('Agent result or session cleanup did not verify');
  }
  await checkRevision();

  const hash = value => createHash('sha256').update(value).digest('hex');
  console.log(JSON.stringify({
    git_sha: expectedSha,
    provider: run.provider,
    result_sha256: hash(challenge),
    session_id_sha256: hash(run.session_id),
    cleanup_status: run.cleanup_status,
  }));
}

verify().catch(error => {
  console.error('Agents API smoke failed: ' + error.message);
  process.exitCode = 1;
});
