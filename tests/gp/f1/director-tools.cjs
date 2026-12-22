const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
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
function issue() {
  const body =
    encode({ alg: 'RS256', kid: 'local' }) +
    '.' +
    encode({
      iss,
      aud: [aud],
      email,
      exp: Math.floor(Date.now() / 1000) + 300,
    });
  return body + '.' + sign('sha256', Buffer.from(body), privateKey).toString('base64url');
}
const valid = issue();
const transport = `
const network = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url) === '${iss}/cdn-cgi/access/certs' && options?.method === 'GET' && options.redirect === 'manual') {
    return Response.json(${JSON.stringify({ keys })});
  }
  if (new URL(url).origin !== 'http://127.0.0.1:5221') throw Error('离线测试不允许外部请求');
  return network(url, options);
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
    { env: config, detached: true, stdio: 'ignore' },
  );
  return {
    child,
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
async function tools() {
  const requests = [];
  const secret = randomUUID();
  const health = {
    git_sha: require('node:crypto').randomBytes(20).toString('hex'),
    version: '1.22.8',
    uptime_seconds: 388,
  };
  const map = {
    scope_key: 'cecelia',
    manifest_version: 17,
    nodes: [{ type: 'goal' }, { type: 'job' }, { type: 'goal' }],
    edges: [{ type: 'owns' }],
  };
  const mapPath = '/api/brain/map?scope=cecelia',
    healthPath = '/api/brain/health';
  let fault = '';
  const brain = createServer((req, res) => {
    requests.push([req.method, req.url]);
    if (fault === 'timeout') return;
    if (fault === 'redirect') return res.writeHead(302, { Location: '/private' }).end();
    if (fault === 'http') return res.writeHead(503).end(secret);
    const data = req.url === mapPath ? map : health;
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        ...data,
        secret,
        ...(fault === 'scope' && { scope_key: 'other' }),
        ...(fault === 'invalid' && { git_sha: secret }),
      }),
    );
  });
  brain.listen(5221, '127.0.0.1');
  await once(brain, 'listening');
  const service = launch(env);
  let client;
  try {
    const probe = await firstRequest(
      service,
      { [header]: valid },
      {
        method: 'tools/call',
        params: { name: 'get_deployment_status', arguments: {} },
      },
    );
    assert.equal(probe.status, 200);
    assert.deepEqual(JSON.parse((await probe.json()).result.content[0].text), health);
    assert.deepEqual(requests.splice(0), [['GET', healthPath]]);
    client = await connect(endpoint, { [header]: valid });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['get_deployment_status', 'get_map_summary']);
    for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, true);
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const read = async (name) => {
      const result = await call(name);
      assert.ok(!result.isError);
      assert.ok(!JSON.stringify(result).includes(secret));
      assert.equal(result.content.length, 1);
      return JSON.parse(result.content[0].text);
    };
    assert.deepEqual(await read('get_map_summary'), {
      scope_key: 'cecelia',
      manifest_version: 17,
      nodes_by_type: { goal: 2, job: 1 },
      edges_by_type: { owns: 1 },
    });
    assert.deepEqual(await read('get_deployment_status'), health);
    assert.deepEqual(requests, [
      ['GET', mapPath],
      ['GET', healthPath],
    ]);
    for (const [name, args] of [
      ['get_service_logs', {}],
      ['get_map_summary', { url: 'http://127.0.0.1:5221/private' }],
    ]) {
      try {
        assert.equal((await call(name, args)).isError, true);
      } catch (err) {
        if (![-32602, -32601].includes(err.code)) throw err;
      }
    }
    assert.equal(requests.length, 2);
    for (const [failure, name] of [
      ['scope', 'get_map_summary'],
      ['http', 'get_map_summary'],
      ['invalid', 'get_deployment_status'],
      ['redirect', 'get_deployment_status'],
      ['timeout', 'get_deployment_status'],
    ]) {
      fault = failure;
      const start = Date.now();
      const result = await call(name);
      assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes(secret));
      assert.ok(Date.now() - start < 8000);
    }
    assert.deepEqual(
      requests.slice(2),
      [mapPath, mapPath, healthPath, healthPath, healthPath].map((path) => ['GET', path]),
    );
  } finally {
    await service.stop();
    brain.close();
    brain.closeAllConnections();
    await client?.close();
  }
}
async function run() {
  if (process.platform !== 'linux' || process.getuid() === 0) throw Error('需要 Linux 普通用户');
  if (listeningSockets().length) throw Error('需要独立的网络命名空间');
  await tools();
}
run().catch((err) => {
  console.error(
    err.name,
    err.code,
    err.stack?.split('\n').find((line) => line.trim().startsWith('at ')),
  );
  process.exitCode = err.code === 'ERR_ASSERTION' ? 1 : 125;
});
