import { managementTools, registerManagement } from './src/director-management.js';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const issuer = 'https://zenithjoy.cloudflareaccess.com';
const categories = z.array(z.object({ type: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }))
  .transform(items => {
    const counts = Object.create(null);
    for (const { type } of items) counts[type] = (counts[type] ?? 0) + 1;
    return counts;
  });

const tools = {
  get_map_summary: {
    description: '读取 Cecelia 地图版本和各类节点、关系的数量。',
    path: 'map?scope=cecelia',
    schema: z.object({
      scope_key: z.literal('cecelia'),
      manifest_version: z.int().nonnegative(),
      nodes: categories,
      edges: categories,
    }).transform(({ scope_key, manifest_version, nodes, edges }) => ({
      scope_key, manifest_version, nodes_by_type: nodes, edges_by_type: edges,
    })),
  },
  get_deployment_status: {
    description: '读取当前 Brain 进程的部署提交、版本和运行秒数。',
    path: 'health',
    schema: z.object({
      git_sha: z.string().regex(/^[0-9a-f]{40}$/),
      version: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/),
      uptime_seconds: z.number().nonnegative(),
    }),
  },
};

async function readBrain({ path, schema }) {
  try {
    const response = await fetch('http://127.0.0.1:5221/api/brain/' + path, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Brain 请求失败');
    const summary = schema.parse(await response.json());
    return { content: [{ type: 'text', text: JSON.stringify(summary) }] };
  } catch {
    return { isError: true, content: [{ type: 'text', text: '无法获取有效的 Brain 摘要' }] };
  }
}

async function handleMcp(req, res, management) {
  const server = new McpServer({ name: 'cecelia-director', version: '1.0.0' });
  for (const [name, tool] of Object.entries(tools)) {
    server.registerTool(name, {
      description: tool.description,
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    }, () => readBrain(tool));
  }
  registerManagement(server, management);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, enableJsonResponse: true,
  });
  res.once('close', () => server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

export function createDirectorApp({
  aud = process.env.DIRECTOR_ACCESS_AUD,
  email = process.env.DIRECTOR_ACCESS_EMAIL,
  jwks = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer)),
} = {}) {
  if (!aud?.trim() || !email?.trim()) {
    throw new Error('必须配置 DIRECTOR_ACCESS_AUD 和 DIRECTOR_ACCESS_EMAIL');
  }
  const management = managementTools(process.env);
  const app = express();
  app.enable('case sensitive routing');
  app.enable('strict routing');
  const limit = rateLimit({
    windowMs: 60_000, limit: 20, keyGenerator: () => 'director',
    standardHeaders: true, legacyHeaders: false,
  });
  async function authenticate(req, res, next) {
    try {
      const { payload } = await jwtVerify(req.get('Cf-Access-Jwt-Assertion'), jwks, {
        issuer, audience: aud, algorithms: ['RS256'], requiredClaims: ['exp', 'email'],
      });
      if (payload.email !== email) return res.sendStatus(403);
    } catch {
      return res.sendStatus(401);
    }
    next();
  }
  app.post('/mcp', limit, authenticate, express.json(), (req, res, next) => {
    handleMcp(req, res, management).catch(next);
  });
  app.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    });
  });
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return res.end();
    res.sendStatus(error.status === 400 ? 400 : 500);
  });
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createDirectorApp().listen(8788, '127.0.0.1');
}
