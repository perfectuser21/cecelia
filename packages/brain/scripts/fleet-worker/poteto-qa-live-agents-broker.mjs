#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { runOpenAIAgent } from '../../src/lib/openai-agents-client.js';
import { createLiveAgentsUpstream } from './poteto-qa-live-agents-upstream.mjs';
import { openLiveAgentsSocket } from './poteto-qa-live-agents-wire.mjs';

const maxInput = 4096;
const candidateSocket = '/run/qa-openai/agents.sock';
const fail = () => { throw Error('poteto_qa_live_agents_broker_control_invalid'); };

async function* controlMessages(input) {
  let pending = '';
  input.setEncoding('utf8');
  for await (const chunk of input) {
    pending += chunk;
    if (Buffer.byteLength(pending) > maxInput) fail();
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      yield JSON.parse(line);
    }
  }
  if (pending) fail();
}

// stdin/stdout are held by the protected launcher. Only the separate Unix socket is given to the candidate.
export async function serveLiveAgentsBroker({ input, messages = controlMessages(input), output, socket, runAgent, model }) {
  const begin = createLiveAgentsUpstream({ model, runAgent });
  let exchanged;
  const server = await openLiveAgentsSocket(socket, (url, options) => exchanged
    ? exchanged.request(url, options)
    : new Response(null, { status: 403 }));
  const reply = body => new Promise((resolve, reject) => {
    output.write(JSON.stringify(body) + '\n', error => error ? reject(error) : resolve());
  });
  try {
    await reply({ status: 'ready' });
    for await (const message of messages) {
      const shape = Object.keys(message ?? {}).sort().join(',');
      if (message?.op === 'begin' && shape === 'challenge,op,prompt' && !exchanged) {
        exchanged = begin({ challenge: message.challenge, prompt: message.prompt });
        await reply({ status: 'ready_for_candidate' });
      } else if (message?.op === 'read' && shape === 'op' && exchanged) {
        await reply({ status: 'observed', observation: exchanged.read() });
      } else if (message?.op === 'close' && shape === 'op') {
        await reply({ status: 'closed' });
        return;
      } else {
        fail();
      }
    }
  } finally {
    exchanged?.close();
    await server.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const messages = controlMessages(process.stdin);
    const first = await messages.next();
    const apiKey = first.value?.key;
    if (first.value?.op !== 'configure' || Object.keys(first.value).sort().join(',') !== 'key,op'
      || typeof apiKey !== 'string' || !/^sk-[A-Za-z0-9_-]{20,512}$/u.test(apiKey)) fail();
    await serveLiveAgentsBroker({ messages, output: process.stdout, socket: candidateSocket,
      model: process.env.OPENAI_AGENTS_MODEL, runAgent: options => runOpenAIAgent({ ...options, apiKey }) });
  } catch {
    process.stderr.write('poteto_qa_live_agents_broker_failed\n');
    process.exitCode = 1;
  }
}
