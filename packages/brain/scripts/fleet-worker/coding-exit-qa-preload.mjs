import http from 'node:http';

const origin = 'http://127.0.0.1:9';
const inspectPath = '/coding/runs/inspect';
const startPath = '/coding/runs/start';
const defaultSocket = '/run/qa-fleet/worker.sock';
const maxBytes = 4096;

export function createFleetFetch({ socketPath = defaultSocket } = {}) {
  return async (url, options = {}) => {
    const requestedUrl = String(url);
    const inspect = requestedUrl === origin + inspectPath;
    const start = requestedUrl === origin + startPath;
    if (!inspect && !start) {
      throw Error('coding_exit_qa_network_denied');
    }
    const validBody = typeof options.body === 'string' && Buffer.byteLength(options.body) <= maxBytes;
    if (inspect && (options.method !== 'POST' || !validBody)) throw Error('coding_exit_qa_network_denied');
    const body = validBody ? options.body : '';
    const method = start && (typeof options.method !== 'string' || !/^[A-Z]{1,16}$/.test(options.method))
      ? 'POST' : options.method;
    let headers;
    try { headers = new Headers(options.headers); }
    catch (error) {
      if (!start) throw error;
      headers = new Headers();
    }
    const authorization = headers.get('authorization');
    const contentType = headers.get('content-type');
    if (inspect && (!authorization || contentType !== 'application/json')) throw Error('coding_exit_qa_request_invalid');
    const forwarded = { 'content-length': Buffer.byteLength(body),
      ...(authorization && { authorization }), ...(contentType && { 'content-type': contentType }) };
    return new Promise((resolve, reject) => {
      const request = http.request({ socketPath, path: inspect ? inspectPath : startPath, method,
        headers: forwarded, signal: options.signal }, response => {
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
