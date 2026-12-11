import { requestLiveAgentsSocket } from './poteto-qa-live-agents-wire.mjs';

const upstream = 'https://api.openai.com/v1/agents/sessions';
const socket = '/run/qa-openai/agents.sock';
const originalFetch = globalThis.fetch;

globalThis.fetch = (input, options) => {
  const url = input instanceof URL ? input.href : input;
  if (typeof url === 'string' && (url === upstream || url.startsWith(upstream + '/'))) {
    return requestLiveAgentsSocket(socket, url, options);
  }
  return originalFetch(input, options);
};
