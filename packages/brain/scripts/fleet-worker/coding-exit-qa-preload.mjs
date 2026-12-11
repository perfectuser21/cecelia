import http from 'node:http';

const target = 'http://127.0.0.1:9/coding/runs/inspect';
const fleetPath = '/coding/runs/inspect';
const defaultSocket = '/run/qa-fleet/worker.sock';
const maxBytes = 4096;

export function createFleetFetch({ socketPath = defaultSocket } = {}) {
  return async (url, options = {}) => {
    const body = options.body;
    if (String(url) !== target || options.method !== 'POST'
      || typeof body !== 'string' || Buffer.byteLength(body) > maxBytes) {
      throw Error('coding_exit_qa_network_denied');
    }
    const headers = new Headers(options.headers);
    const authorization = headers.get('authorization');
    const contentType = headers.get('content-type');
    if (!authorization || contentType !== 'application/json') throw Error('coding_exit_qa_request_invalid');
    return new Promise((resolve, reject) => {
      const request = http.request({ socketPath, path: fleetPath, method: 'POST',
        headers: { authorization, 'content-type': contentType, 'content-length': Buffer.byteLength(body) },
        signal: options.signal }, response => {
        const chunks = [];
        let length = 0;
        response.on('data', chunk => {
          length += chunk.length;
          if (length > maxBytes) response.destroy(Error('coding_exit_qa_response_oversize'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          if (!Number.isInteger(response.statusCode) || response.statusCode < 200 || response.statusCode > 599) {
            reject(Error('coding_exit_qa_response_invalid'));
            return;
          }
          const bytes = Buffer.concat(chunks);
          const empty = [204, 205, 304].includes(response.statusCode);
          if (empty && bytes.length) { reject(Error('coding_exit_qa_response_invalid')); return; }
          resolve(new Response(empty ? null : bytes, { status: response.statusCode,
            headers: { 'content-type': response.headers['content-type'] || 'application/json' } }));
        });
      });
      request.setTimeout(5000, () => request.destroy(Error('coding_exit_qa_timeout')));
      request.on('error', reject);
      request.end(body);
    });
  };
}

if (process.argv[1] === '/proof/coding-exit-qa-scheduler.mjs') {
  globalThis.fetch = createFleetFetch();
}
