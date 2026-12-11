import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { serveLiveAgentsBroker } from './poteto-qa-live-agents-broker.mjs';
import { requestLiveAgentsSocket } from './poteto-qa-live-agents-wire.mjs';

it('keeper 配置挑战，候选套接字只处理固定上游请求，签发侧读回独立证明', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-broker-'));
  const socket = path.join(directory, 'agent.sock');
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = readline.createInterface({ input: output })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const send = data => input.write(JSON.stringify(data) + '\n');
  const challenge = 'BRAIN_AGENT_' + 'a'.repeat(48);
  const prompt = 'Respond with exactly this text and nothing else: ' + challenge;
  const model = 'test-model';
  const url = 'https://api.openai.com/v1/agents/sessions';
  const runAgent = vi.fn(async () => ({ text: challenge, sessionId: 'sess_test', cleanupStatus: 'deleted' }));
  const running = serveLiveAgentsBroker({ input, output, socket, runAgent, model });
  try {
    expect(await read()).toEqual({ status: 'ready' });
    const request = () => requestLiveAgentsSocket(socket, url, { method: 'POST', body: JSON.stringify({
      agent: { model }, environment: { type: 'none' }, input: prompt, stream: true,
    }) });
    expect((await request()).status).toBe(403);
    send({ op: 'begin', challenge, prompt });
    expect(await read()).toEqual({ status: 'ready_for_candidate' });
    expect((await request()).status).toBe(200);
    expect((await requestLiveAgentsSocket(socket, url + '/sess_test', { method: 'DELETE' })).status).toBe(204);
    send({ op: 'read' });
    const hash = value => createHash('sha256').update(value).digest('hex');
    expect(await read()).toEqual({ status: 'observed', observation: { response_sha256: hash(challenge),
      session_id_sha256: hash('sess_test'), cleanup_status: 'deleted' } });
    expect(runAgent).toHaveBeenCalledOnce();
    send({ op: 'close' });
    expect(await read()).toEqual({ status: 'closed' });
    await running;
  } finally {
    input.end();
    await running.catch(() => {});
    output.end();
    await fs.rmdir(directory);
  }
});
