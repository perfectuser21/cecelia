const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { readFileSync } = require('node:fs');
const { randomUUID, generateKeyPairSync, sign } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const iss = 'https://zenithjoy.cloudflareaccess.com';
const email = randomUUID() + '@example.invalid',
  aud = randomUUID();
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keys = [{ ...publicKey.export({ format: 'jwk' }), kid: 'local' }];
const endpoint = new URL('http://127.0.0.1:8788/mcp');
const header = 'Cf-Access-Jwt-Assertion';
const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
function issue(claims = {}, algorithm = 'RS256') {
  const body =
    encode({ alg: algorithm, kid: 'local' }) +
    '.' +
    encode({
      iss,
      aud: [aud],
      email,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...claims,
    });
  return (
    body +
    '.' +
    sign(algorithm === 'RS384' ? 'sha384' : 'sha256', Buffer.from(body), privateKey).toString('base64url')
  );
}
const valid = issue();
const transport = `
globalThis.fetch = async (url, options) => {
  if (String(url) === '${iss}/cdn-cgi/access/certs' && options?.method === 'GET' && options.redirect === 'manual') {
    return Response.json(${JSON.stringify({ keys })});
  }
  throw Error('离线测试不允许外部请求');
};`;
const env = {
  HOME: '/tmp',
  PATH: process.env.PATH,
  DIRECTOR_ACCESS_AUD: aud,
  DIRECTOR_ACCESS_EMAIL: email,
  NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(transport).toString('base64'),
};
function launch(config) {
  const child = spawn(
    'npm',
    ['--prefix', 'packages/mcp-readonly', '--silent', 'run', '--if-present', 'start:director'],
    { env: config, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let logs = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => {
      logs += data;
    });
  return {
    child,
    output: () => logs,
    async stop() {
      if (child.exitCode === null && !child.signalCode) {
        const closed = once(child, 'close', { signal: AbortSignal.timeout(3000) });
        process.kill(-child.pid, 'SIGTERM');
        await closed;
      }
    },
  };
}
async function connect(url, headers) {
  const client = new Client({ name: 'offline', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}
async function firstRequest(service, headers, rpc) {
  for (let i = 0; i < 100; i++) {
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...rpc }),
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      if (err.cause?.code !== 'ECONNREFUSED') throw err;
      if (service.child.signalCode || (service.child.exitCode !== null && service.child.exitCode !== 0)) {
        throw Error('启动异常');
      }
      if (service.child.exitCode === 0) break;
      await wait(40);
    }
  }
  if (service.child.exitCode !== 0) throw Error('启动超时');
  const operation = rpc.params?.name ?? rpc.method;
  process.stderr.write('本机 Director 未响应 ' + operation + '\n');
  assert.fail('未收到 MCP 响应');
}
function listeningSockets() {
  return ['tcp', 'tcp6']
    .flatMap((proto) => readFileSync('/proc/net/' + proto, 'utf8').split('\n'))
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[3] === '0A')
    .map((row) => row[1]);
}
async function access() {
  const service = launch(env);
  try {
    const anonymous = await firstRequest(service, {}, { method: 'tools/list' });
    assert.equal(anonymous.status, 401);
    assert.ok(!(await anonymous.text()).includes('get_map_summary'));
    assert.deepEqual(listeningSockets(), ['0100007F:2254']);
    const client = await connect(endpoint, { [header]: valid });
    const list = await client.listTools();
    assert.deepEqual(list.tools.map((t) => t.name).sort(), ['get_deployment_status', 'get_map_summary']);
    await client.close();
    const rejected = [
      null,
      issue({ iss: 'https://example.invalid' }),
      issue({ aud: 'other' }),
      issue({ email: 'other@example.invalid' }),
      issue({ exp: undefined }),
      issue({ exp: 1 }),
      issue({}, 'RS384'),
      valid.replace(/\.[^.]+$/, '.' + Buffer.alloc(256).toString('base64url')),
    ];
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Cf-Access-Authenticated-User-Email': email,
      Authorization: 'Bearer legacy-only',
    };
    for (const token of rejected)
      for (const method of ['tools/list', 'tools/call']) {
        const params = method === 'tools/list' ? {} : { name: 'get_deployment_status', arguments: {} };
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { ...headers, ...(token && { [header]: token }) },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method, params }),
        });
        assert.ok([401, 403].includes(res.status));
        assert.doesNotMatch(await res.text(), /get_map_summary|get_deployment_status|git_sha/);
      }
    const limited = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, [header]: valid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    });
    assert.equal(limited.status, 429);
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const res = await fetch(endpoint, { method, headers: { [header]: valid } });
      assert.equal(res.status, 405);
      assert.equal((await res.json()).error.code, -32000);
    }
    for (const path of ['/health', '/mcp/', '/MCP']) {
      assert.equal((await fetch(new URL(path, endpoint), { method: 'POST' })).status, 404);
    }
    await service.stop();
    for (const value of [email, aud, valid, ...rejected.filter(Boolean), 'other@example.invalid', 'legacy-only']) {
      assert.ok(!service.output().includes(value));
    }
  } finally {
    await service.stop();
  }
  const another = launch(env);
  try {
    const invalid = ['malformed', issue({ email: undefined }), issue({ aud: undefined })];
    for (const token of invalid) {
      for (const method of ['tools/list', 'tools/call']) {
        const params = method === 'tools/list' ? {} : { name: 'get_map_summary', arguments: {} };
        const denied = await firstRequest(another, { [header]: token }, { method, params });
        assert.equal(denied.status, 401);
      }
    }
  } finally {
    await another.stop();
  }
  for (const key of ['DIRECTOR_ACCESS_EMAIL', 'DIRECTOR_ACCESS_AUD']) {
    const config = { ...env };
    delete config[key];
    const missing = launch(config);
    try {
      const [status] = await once(missing.child, 'close', { signal: AbortSignal.timeout(3000) });
      assert.equal(status, 1);
      assert.ok(missing.output().includes(key));
      assert.ok(!missing.output().includes(email));
    } finally {
      await missing.stop();
    }
  }
}
async function run() {
  if (process.platform !== 'linux' || process.getuid() === 0) throw Error('需要 Linux 普通用户');
  if (listeningSockets().length) throw Error('需要独立的网络命名空间');
  await access();
}
run().catch((err) => {
  console.error(
    err.name,
    err.code,
    err.stack?.split('\n').find((line) => line.trim().startsWith('at ')),
  );
  process.exitCode = err.code === 'ERR_ASSERTION' ? 1 : 125;
});
