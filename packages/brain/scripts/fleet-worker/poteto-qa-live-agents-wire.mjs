import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const endpoint = 'https://api.openai.com/v1/agents/sessions';
const socketRoute = '/agents-qa';
const limit = 8192;
const timeoutMs = 125_000;
const fail = reason => Error('poteto_qa_live_agents_wire_' + reason);

function validSocket(socket) {
  return typeof socket === 'string' && path.isAbsolute(socket) && path.normalize(socket) === socket
    && Buffer.byteLength(socket) < 104 && !socket.includes('\0');
}

function validRequest({ url, method, body } = {}) {
  return (method === 'POST' && url === endpoint && typeof body === 'string' && Buffer.byteLength(body) <= 4096)
    || (method === 'DELETE' && typeof url === 'string' && url.startsWith(endpoint + '/') && body === undefined
      && /^sess_[A-Za-z0-9_-]{1,128}$/u.test(url.slice(endpoint.length + 1)));
}

async function limited(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw fail('size_limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function openLiveAgentsSocket(socket, handler) {
  if (!validSocket(socket) || typeof handler !== 'function') throw fail('configuration_invalid');
  const server = http.createServer(async (request, response) => {
    const abort = () => response.destroy();
    const deadline = setTimeout(abort, timeoutMs);
    try {
      if (request.method !== 'POST' || request.url !== socketRoute) return response.writeHead(403).end();
      const data = JSON.parse((await limited(request)).toString('utf8'));
      if (!data || Object.keys(data).some(key => !['url', 'method', 'body'].includes(key))
        || !validRequest(data)) return response.writeHead(403).end();
      const reply = await handler(data.url, { method: data.method, body: data.body });
      const bytes = reply.body ? await limited(reply.body) : null;
      response.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'text/plain' });
      response.end(bytes);
    } catch {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    } finally {
      clearTimeout(deadline);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  const close = () => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  try {
    await fs.chmod(socket, 0o660);
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}

export async function requestLiveAgentsSocket(socket, url, { method, body, signal } = {}) {
  if (!validSocket(socket) || !validRequest({ url, method, body })) throw fail('request_invalid');
  const payload = JSON.stringify({ url, method, body });
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const request = http.request({
      socketPath: socket, path: socketRoute, method: 'POST', agent: false,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, async response => {
      try {
        const contents = await limited(response);
        const status = response.statusCode;
        resolve(new Response(status === 204 ? null : contents, { status,
          headers: { 'content-type': response.headers['content-type'] ?? 'text/plain' } }));
      } catch { reject(fail('response_invalid')); }
    });
    request.once('error', () => reject(fail('request_failed')));
    request.end(payload);
  });
}
