import { managementTools, registerManagement } from './src/director-management.js';
import { DirectorReadError } from './src/director-reads.js';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { MemoryStore, rateLimit } from 'express-rate-limit';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema, InitializeRequestSchema, InitializedNotificationSchema,
  JSONRPCRequestSchema, JSONRPCNotificationSchema, ListToolsRequestSchema, PingRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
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

const readRequest = z.union([InitializeRequestSchema, ListToolsRequestSchema, PingRequestSchema]);
const eventMethods = new Set(['events/list', 'events/subscribe', 'events/unsubscribe']);
const eventRequest = z.discriminatedUnion('method', [
  z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]), method: z.literal('events/list'),
    params: z.object({ cursor: z.null().optional() }).strict().default({}) }).strict(),
  z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]), method: z.literal('events/subscribe'), params: z.object({
    name: z.enum(['task.blocked', 'task.result_ready', 'task.decision_required']),
    arguments: z.object({ project_id: z.string().uuid(), task_id: z.string().uuid().optional() }).strict(),
    delivery: z.object({ mode: z.literal('webhook'), url: z.string().url(), secret: z.string() }).strict(), cursor: z.null(),
  }).strict() }).strict(),
  z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]), method: z.literal('events/unsubscribe'),
    params: z.object({ id: z.string().regex(/^sub_[0-9a-f]{40}$/) }).strict() }).strict(),
]);

function isRead(body, management) {
  if (body?.method === 'notifications/initialized') {
    return JSONRPCNotificationSchema.safeParse(body).success && InitializedNotificationSchema.safeParse(body).success;
  }
  if (!JSONRPCRequestSchema.safeParse(body).success) return false;
  if (eventMethods.has(body.method)) return body.method === 'events/list';
  if (body.method !== 'tools/call') return readRequest.safeParse(body).success;
  if (!CallToolRequestSchema.safeParse(body).success) return false;
  const name = body.params.name;
  return Object.hasOwn(tools, name) || (Object.hasOwn(management, name) && !management[name].write);
}

function perMinute(limit) {
  return rateLimit({
    windowMs: 60_000, limit, keyGenerator: () => 'director',
    standardHeaders: true, legacyHeaders: false,
  });
}

function eventsConfigured(env = process.env) {
  return env.DIRECTOR_MANAGEMENT_READS === '1' && Boolean(env.CECELIA_INTERNAL_TOKEN?.trim())
    && Boolean(env.DIRECTOR_AREA_ID?.trim());
}

async function eventsReady() {
  if (!eventsConfigured()) return false;
  try {
    const response = await fetch('http://127.0.0.1:5221/api/brain/internal/mcp-events/readiness', {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'X-Internal-Token': process.env.CECELIA_INTERNAL_TOKEN },
    });
    return response.ok && (await response.json()).ready === true;
  } catch { return false; }
}

async function handleMcp(req, res, management, run = fn => fn(), enableEvents = false) {
  const server = new McpServer({ name: 'cecelia-director', version: '1.0.0' });
  if (enableEvents) server.server.registerCapabilities({ events: {} });
  for (const [name, tool] of Object.entries(tools)) {
    server.registerTool(name, {
      description: tool.description,
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    }, () => run(() => readBrain(tool)));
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
  directorSha = /^file:\/\/\/mnt\/openclaw_data\/cecelia-director\/([a-f0-9]{40})\/packages\/mcp-readonly\/director\.js$/.exec(import.meta.url)?.[1],
  aud = process.env.DIRECTOR_ACCESS_AUD,
  email = process.env.DIRECTOR_ACCESS_EMAIL,
  jwks = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer)),
  authenticate: authenticateOverride,
  recordFailure = record => console.warn(JSON.stringify(record)),
} = {}) {
  if (!aud?.trim() || !email?.trim()) {
    throw new Error('必须配置 DIRECTOR_ACCESS_AUD 和 DIRECTOR_ACCESS_EMAIL');
  }
  const management = managementTools(process.env);
  const app = express();
  app.enable('case sensitive routing');
  app.enable('strict routing');
  const rpm = process.env.DIRECTOR_READ_RPM;
  const reads = perMinute(/^\d+$/.test(rpm) && rpm >= 20 && rpm <= 400 ? Number(rpm) : 20);
  const writes = perMinute(20);
  let activeReads = 0;
  const waitingReads = new Set();
  const authStore = new MemoryStore();
  const authLimit = rateLimit({
    windowMs: 60_000, limit: 20, keyGenerator: () => 'director',
    standardHeaders: true, legacyHeaders: false, store: authStore,
  });
  async function authenticateJwt(req, res, next) {
    const resetAt = req.rateLimit.resetTime.getTime();
    try {
      const { payload } = await jwtVerify(req.get('Cf-Access-Jwt-Assertion'), jwks, {
        issuer, audience: aud, algorithms: ['RS256'], requiredClaims: ['exp', 'email'],
      });
      if (payload.email !== email) return res.sendStatus(403);
    } catch {
      return res.sendStatus(401);
    }
    if (Date.now() < resetAt) await authStore.decrement(req.rateLimit.key);
    next();
  }
  const authenticate = authenticateOverride ?? authenticateJwt;
  function limitRequest(req, res, next) {
    res.locals.read = isRead(req.body, management);
    const limit = res.locals.read ? reads : writes;
    limit(req, res, next);
  }
  async function dispatch(req, res, next) {
    if (Array.isArray(req.body)) return res.sendStatus(400);
    if (eventMethods.has(req.body?.method)) return handleEvent(req, res).catch(next);
    if (!res.locals.read || req.body.method !== 'tools/call') {
      const enableEvents = req.body?.method === 'initialize' && await eventsReady();
      return handleMcp(req, res, management, fn => fn(), enableEvents).catch(next);
    }
    if (res.destroyed) return;
    if (activeReads < 4) return startRead(req, res, next);
    const reject = () => res.set('Retry-After', '1').sendStatus(429);
    if (waitingReads.size >= 2) return reject();
    const deadline = performance.now() + 200;
    function cancel() {
      clearTimeout(timer);
      waitingReads.delete(resume);
      res.off('close', cancel);
    }
    function resume() {
      cancel();
      if (res.destroyed) return false;
      if (performance.now() >= deadline) {
        reject();
        return false;
      }
      startRead(req, res, next);
      return true;
    }
    const timer = setTimeout(() => {
      cancel();
      if (!res.destroyed) reject();
    }, 200);
    waitingReads.add(resume);
    res.once('close', cancel);
  }
  async function handleEvent(req, res) {
    if (!eventsConfigured()) return res.sendStatus(403);
    if (!await eventsReady()) return res.sendStatus(503);
    const parsed = eventRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ jsonrpc: '2.0', id: req.body?.id ?? null,
      error: { code: -32602, message: 'Invalid event parameters.' } });
    let response;
    try {
      response = await fetch('http://127.0.0.1:5221/api/brain/internal/mcp-events', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { 'Content-Type': 'application/json', 'X-Internal-Token': process.env.CECELIA_INTERNAL_TOKEN },
        body: JSON.stringify({ method: parsed.data.method, params: parsed.data.params ?? {}, principal: email,
          area_id: process.env.DIRECTOR_AREA_ID }),
      });
    } catch {
      recordFailure({ component: 'director_mcp', code: 'event_proxy_failed', method: parsed.data.method,
        recorded_at: new Date().toISOString() });
      return res.status(502).json({ jsonrpc: '2.0', id: req.body.id,
        error: { code: -32603, message: 'Event request failed.' } });
    }
    const value = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status >= 500 ? 502 : 400).json({ jsonrpc: '2.0', id: req.body.id,
      error: { code: value.code ?? -32602, message: value.error ?? 'Event request failed.' } });
    return res.json({ jsonrpc: '2.0', id: req.body.id, result: value });
  }
  function release() {
    activeReads--;
    for (const resume of waitingReads) {
      if (resume()) break;
    }
  }
  function startRead(req, res, next) {
    activeReads++;
    res.once('close', release);
    async function run(fn) {
      if (res.destroyed) throw new Error('连接已关闭');
      res.off('close', release);
      try {
        return await fn();
      } finally {
        release();
      }
    }
    const name = req.body.params.name;
    const tool = management[name];
    async function execute(args) {
      const answer = await tool.run(args);
      if (args.automation && args.automation.director_sha !== directorSha) throw new DirectorReadError('DIRECTOR_VERSION_MISMATCH');
      const candidate = answer.result?.ship_candidate;
      if (name === 'get_task_result' && answer.result && process.env.CECELIA_INTERNAL_TOKEN) {
        await fetch('http://127.0.0.1:5221/api/brain/internal/mcp-events/record-result', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { 'Content-Type': 'application/json', 'X-Internal-Token': process.env.CECELIA_INTERNAL_TOKEN },
          body: JSON.stringify({ area_id: process.env.DIRECTOR_AREA_ID, project_id: args.project_id,
            task_id: args.task_id, source_revision: directorSha ?? 'director-unversioned' }),
        }).catch(() => recordFailure({ component: 'director_mcp', code: 'result_event_record_failed',
          task_id: args.task_id, recorded_at: new Date().toISOString() }));
      }
      if (name !== 'get_task_result') return answer;
      const historical = answer.result?.historical_delivery;
      let delivery;
      if (historical) {
        if (historical.receipt) return answer;
        if (args.automation || !/^[a-f0-9]{40}$/.test(directorSha ?? '')) throw new Error('历史投递版本不符');
        const {proof_id, proof_sha256, pr_number, head_sha, merge_sha} = historical;
        delivery = {mode:'historical_delivery', proof_id, proof_sha256, pr_number, head_sha, merge_sha, director_sha:directorSha};
      } else {
        if (candidate?.repo !== 'perfectuser21/cecelia' || !answer.result.merge || !directorSha) return answer;
        delivery = { ...answer.result.merge, director_sha: directorSha,
          ...(args.automation && { mode: 'authorized_automation' }) };
      }
      const receipt_id = randomUUID();
      res.once('finish', () => {
        if (res.statusCode !== 200) return;
        const event = { receipt_id, project_id: args.project_id, task_id: args.task_id,
          ...delivery, delivered_at: new Date().toISOString() };
        process.stdout.write('director.delivery ' + JSON.stringify(event) + '\n');
      });
      return { ...answer, delivery, receipt_id };
    }
    const registry = tool
      ? { ...management, [name]: { ...tool, run: args => run(() => execute(args)) } }
      : management;
    handleMcp(req, res, registry, run, false).catch(next);
  }
  const parse = express.json();
  app.post('/mcp', authLimit, authenticate, (req, res, next) => {
    parse(req, res, error => {
      if (error) return writes(req, res, failure => next(failure ?? error));
      next();
    });
  }, limitRequest, dispatch);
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
