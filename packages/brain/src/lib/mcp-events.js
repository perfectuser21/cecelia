import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

const MAX_BODY = 256 * 1024;
const EVENT_NAMES = ['task.blocked', 'task.result_ready', 'task.decision_required'];
const BLOCKED_CIDRS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

const baseInput = {
  type: 'object', properties: {
    project_id: { type: 'string', format: 'uuid' }, task_id: { type: 'string', format: 'uuid' },
  }, required: ['project_id'], additionalProperties: false,
};

export function eventCatalog() {
  const payload = extra => ({ type: 'object', properties: {
    project_id: { type: 'string' }, task_id: { type: 'string' }, ...extra,
  }, required: ['project_id', 'task_id', ...Object.keys(extra)], additionalProperties: false });
  return [
    { name: 'task.blocked', description: '授权范围内的任务进入阻塞状态。', delivery: ['webhook'], inputSchema: baseInput,
      payloadSchema: payload({ reason_code: { type: 'string' } }) },
    { name: 'task.result_ready', description: '任务结果已可由 get_task_result 回读，或任务已完成。', delivery: ['webhook'], inputSchema: baseInput,
      payloadSchema: payload({ result_state: { enum: ['readable', 'completed'] }, acceptance: { enum: ['code_merged', 'runtime_accepted'] } }) },
    { name: 'task.decision_required', description: '授权范围内的任务需要用户决策。', delivery: ['webhook'], inputSchema: baseInput,
      payloadSchema: payload({ reason_code: { type: 'string' } }) },
  ];
}

export function validateWebhookSecret(value) {
  if (typeof value !== 'string' || !value.startsWith('whsec_')) throw Error('webhook_secret_invalid');
  let bytes;
  try { bytes = Buffer.from(value.slice(6), 'base64'); } catch { throw Error('webhook_secret_invalid'); }
  if (bytes.length < 24 || bytes.length > 64 || bytes.toString('base64') !== value.slice(6)) throw Error('webhook_secret_invalid');
  return bytes;
}

export function validateCallbackUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw Error('callback_url_invalid'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) throw Error('callback_url_invalid');
  return url;
}

function ipv4Number(ip) { return ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0; }
export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    return !BLOCKED_CIDRS.some(([base, bits]) => (value >>> (32 - bits)) === (ipv4Number(base) >>> (32 - bits)));
  }
  if (family !== 6) return false;
  const lower = address.toLowerCase();
  return !lower.startsWith('::') && !lower.startsWith('fc') && !lower.startsWith('fd') && !lower.startsWith('fe8')
    && !lower.startsWith('fe9') && !lower.startsWith('fea') && !lower.startsWith('feb')
    && !lower.startsWith('2001:db8') && !lower.startsWith('2001:') && !lower.startsWith('2002:');
}

export function prepareWebhook(subscription, event, unixSeconds = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify(event);
  if (Buffer.byteLength(body) > MAX_BODY) throw Error('event_payload_too_large');
  const key = validateWebhookSecret(subscription.secret);
  const timestamp = String(unixSeconds);
  const signature = createHmac('sha256', key).update(`${event.eventId}.${timestamp}.`).update(body).digest('base64');
  return { body, headers: { 'Content-Type': 'application/json', 'webhook-id': event.eventId,
    'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}`,
    'X-MCP-Subscription-Id': subscription.id } };
}

async function resolvePublic(hostname, resolver = lookup) {
  const rows = await resolver(hostname, { all: true, verbatim: true });
  if (!rows.length || rows.some(row => !isPublicAddress(row.address))) throw Error('callback_address_not_public');
  return rows;
}

export async function secureWebhookPost(urlValue, request, { resolver = lookup, timeout = 10_000, requester = https.request } = {}) {
  const url = validateCallbackUrl(urlValue);
  const addresses = await resolvePublic(url.hostname, resolver);
  const target = addresses[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };
    const req = requester({ protocol: 'https:', hostname: target.address, family: target.family,
      port: url.port || '443', path: `${url.pathname}${url.search}`, servername: url.hostname,
      method: 'POST', headers: { ...request.headers, Host: url.host }, timeout, agent: false,
    }, response => {
      const chunks = []; let size = 0;
      const rejectResponse = error => {
        chunks.length = 0;
        settle(reject, error instanceof Error ? error : Error('callback_response_interrupted'));
      };
      response.once('error', rejectResponse);
      response.once('aborted', () => rejectResponse(Error('callback_response_aborted')));
      response.once('close', () => {
        if (!response.complete) rejectResponse(Error('callback_response_closed'));
      });
      response.on('data', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > 16 * 1024) {
          const error = Error('callback_response_too_large');
          rejectResponse(error);
          response.destroy(error);
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => settle(resolve, { accepted: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(Error('callback_timeout')));
    req.on('error', error => settle(reject, error)); req.end(request.body);
  });
}

const TERMINAL_TASK_STATUSES = new Set(['completed', 'completed_no_pr']);
const TERMINAL_RESULT_STATUSES = new Set(['completed', 'success', 'failed']);

export function isReadableTaskResult({ status, result }) {
  if (TERMINAL_TASK_STATUSES.has(status)) return true;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  if (typeof result.summary === 'string' && result.summary.trim()) return true;
  if (TERMINAL_RESULT_STATUSES.has(result.status)) return true;
  return ['handoff', 'ship_candidate', 'ship_terminal', 'director_delivery', 'foundation_reconciliation']
    .some(key => result[key] && typeof result[key] === 'object' && !Array.isArray(result[key]) && Object.keys(result[key]).length > 0)
    || typeof result.merge?.merged_at === 'string';
}

function resultAcceptance(task) {
  return task.pr_merged_at || task.result?.merge?.merged_at || task.result?.ship_terminal?.merge_sha
    ? 'code_merged' : 'runtime_accepted';
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}

export function createSecretBox(encodedKey = process.env.MCP_EVENTS_ENCRYPTION_KEY) {
  const key = encodedKey && Buffer.from(encodedKey, 'base64');
  if (!key || key.length !== 32) throw Error('mcp_events_encryption_key_invalid');
  return {
    encrypt(secret) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([cipher.update(secret), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64'); },
    decrypt(sealed) { const bytes = Buffer.from(sealed, 'base64'); const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); decipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(); },
  };
}

export function createMcpEventService({ pool, secretBox, decryptSecret, deliver = secureWebhookPost, now = () => new Date() }) {
  let box = secretBox ?? null;
  const getBox = () => (box ??= createSecretBox());
  const decrypt = decryptSecret ?? (value => getBox().decrypt(value));
  async function authorize({ area_id, project_id, task_id }) {
    const { rows } = await pool.query(`SELECT p.id FROM projects p WHERE p.id=$1 AND p.area_id=$2
      AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=$3 AND t.project_id=p.id AND (t.area_id IS NULL OR t.area_id=$2)))`, [project_id, area_id, task_id ?? null]);
    if (!rows.length) { const error = Error('event_scope_denied'); error.status = 403; throw error; }
  }
  async function subscribe(input) {
    if (!EVENT_NAMES.includes(input.name) || input.delivery?.mode !== 'webhook' || input.cursor != null) throw Error('event_subscription_invalid');
    const args = input.arguments ?? {}; await authorize({ ...input, ...args });
    if (!args.project_id || Object.keys(args).some(key => !['project_id', 'task_id'].includes(key))) throw Error('event_arguments_invalid');
    validateWebhookSecret(input.delivery.secret); const url = validateCallbackUrl(input.delivery.url);
    const id = 'sub_' + createHash('sha256').update(canonical([input.principal, url.href, input.name, args])).digest('hex').slice(0, 40);
    const cached = await pool.query(`SELECT 1 AS ok FROM mcp_event_callback_verifications
      WHERE owner_principal=$1 AND url=$2 AND expires_at>NOW()`, [input.principal, url.href]);
    if (!cached.rows.length) {
      const challenge = randomBytes(24).toString('base64url');
      const verificationId = 'msg_verification_' + randomBytes(16).toString('hex');
      const prepared = prepareWebhook({ id, secret: input.delivery.secret }, { type: 'verification', challenge, eventId: verificationId });
      const verified = await deliver(url.href, prepared);
      let echoed; try { echoed = JSON.parse(verified.body).challenge; } catch { echoed = ''; }
      const expected = Buffer.from(challenge), actual = Buffer.from(String(echoed));
      if (!verified.accepted || expected.length !== actual.length || !timingSafeEqual(expected, actual)) { const error = Error('callback_challenge_failed'); error.code = -32015; throw error; }
      await pool.query(`INSERT INTO mcp_event_callback_verifications(owner_principal,url,expires_at)
        VALUES($1,$2,NOW()+INTERVAL '1 hour') ON CONFLICT(owner_principal,url)
        DO UPDATE SET verified_at=NOW(),expires_at=EXCLUDED.expires_at`, [input.principal, url.href]);
    }
    const expires = new Date(now().getTime() + 24 * 60 * 60 * 1000);
    await pool.query(`INSERT INTO mcp_event_subscriptions(id,owner_principal,area_id,project_id,task_id,event_name,arguments,url,encrypted_secret,expires_at,revoked_at,verified_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,NOW()) ON CONFLICT(id) DO UPDATE SET encrypted_secret=EXCLUDED.encrypted_secret,expires_at=EXCLUDED.expires_at,revoked_at=NULL,verified_at=NOW(),updated_at=NOW()`,
    [id, input.principal, input.area_id, args.project_id, args.task_id ?? null, input.name, args, url.href, getBox().encrypt(input.delivery.secret), expires]);
    return { id, refreshBefore: expires.toISOString(), cursor: null, truncated: false };
  }
  async function unsubscribe(input) {
    const result = await pool.query(`UPDATE mcp_event_subscriptions SET revoked_at=NOW(),updated_at=NOW() WHERE id=$1 AND owner_principal=$2 AND area_id=$3 AND revoked_at IS NULL`, [input.id, input.principal, input.area_id]);
    if (!result.rowCount) { const error = Error('event_subscription_denied'); error.status = 403; throw error; }
    return {};
  }
  async function recordEvent({ name, project_id, task_id, data, source_revision }) {
    if (!EVENT_NAMES.includes(name)) throw Error('event_name_invalid');
    const isResult = name === 'task.result_ready';
    const existing = isResult ? (await pool.query(`SELECT id FROM mcp_events
      WHERE event_name=$1 AND project_id=$2 AND task_id=$3 AND data=$4::jsonb
      ORDER BY created_at,id`, [name, project_id, task_id, data])).rows : [];
    let eventId = existing[0]?.id;
    if (!eventId) {
      const identity = isResult ? [name, project_id, task_id, data] : [name, task_id, data, source_revision];
      eventId = 'evt_' + createHash('sha256').update(canonical(identity)).digest('hex').slice(0, 40);
      await pool.query(`INSERT INTO mcp_events(id,event_name,project_id,task_id,data,source_revision)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING`, [eventId, name, project_id, task_id, data, source_revision]);
    }
    const otherIds = existing.slice(1).map(row => row.id);
    await pool.query(`INSERT INTO mcp_event_delivery_attempts(subscription_id,event_id,status,next_attempt_at)
      SELECT s.id,$1,'pending',NOW() FROM mcp_event_subscriptions s
      WHERE s.event_name=$2 AND s.project_id=$3 AND (s.task_id IS NULL OR s.task_id=$4)
        AND s.revoked_at IS NULL AND s.expires_at>NOW()
        AND NOT EXISTS (SELECT 1 FROM mcp_event_delivery_attempts a
          WHERE a.subscription_id=s.id AND a.event_id=ANY($5::text[]))
      ON CONFLICT DO NOTHING`, [eventId, name, project_id, task_id, otherIds]);
    await pool.query(`SELECT pg_notify('mcp_event_ready',$1)`, [eventId]);
    return { eventId };
  }
  async function recordReadableResult({ area_id, project_id, task_id, source_revision }) {
    await authorize({ area_id, project_id, task_id });
    const { rows } = await pool.query(`SELECT id,project_id,status,pr_merged_at,result FROM tasks WHERE id=$1 AND project_id=$2`, [task_id, project_id]);
    const task = rows[0];
    if (!task || !isReadableTaskResult(task)) throw Error('task_result_not_readable');
    const data = {
      project_id: task.project_id, task_id: task.id,
      result_state: TERMINAL_TASK_STATUSES.has(task.status) ? 'completed' : 'readable',
      acceptance: resultAcceptance(task),
    };
    return recordEvent({ name: 'task.result_ready', project_id: task.project_id, task_id: task.id, data, source_revision });
  }
  async function deliverPending(subscriptionId, eventId) {
    const { rows } = await pool.query(`UPDATE mcp_event_delivery_attempts a SET status='delivering',lease_until=NOW()+INTERVAL '30 seconds',updated_at=NOW()
      FROM mcp_event_subscriptions s,mcp_events e
      WHERE a.subscription_id=$1 AND a.event_id=$2 AND s.id=a.subscription_id AND e.id=a.event_id
        AND (a.status IN ('pending','retry') OR (a.status='delivering' AND a.lease_until<=NOW()))
        AND a.next_attempt_at<=NOW() AND a.attempt_count<5 AND s.revoked_at IS NULL AND s.expires_at>NOW()
      RETURNING a.subscription_id,a.event_id,a.attempt_count,s.url,s.encrypted_secret,e.event_name,e.data,e.created_at`, [subscriptionId, eventId]);
    if (!rows.length) return { delivered: false };
    const row = rows[0];
    const event = { eventId: row.event_id, name: row.event_name, timestamp: new Date(row.created_at ?? now()).toISOString(), data: row.data, cursor: null };
    try {
      const receipt = await deliver(row.url, prepareWebhook({ id: row.subscription_id, secret: decrypt(row.encrypted_secret) }, event));
      if (receipt.accepted) await pool.query(`UPDATE mcp_event_delivery_attempts SET status='accepted',lease_until=NULL,attempt_count=attempt_count+1,http_status=$3,accepted_at=NOW(),updated_at=NOW() WHERE subscription_id=$1 AND event_id=$2 AND status='delivering'`, [subscriptionId, eventId, receipt.status]);
      else await pool.query(`UPDATE mcp_event_delivery_attempts SET status=CASE WHEN attempt_count+1>=5 THEN 'failed' ELSE 'retry' END,lease_until=NULL,attempt_count=attempt_count+1,http_status=$3,next_attempt_at=NOW()+make_interval(secs=>LEAST(300,POWER(2,attempt_count+1)::int)),updated_at=NOW() WHERE subscription_id=$1 AND event_id=$2 AND status='delivering'`, [subscriptionId, eventId, receipt.status]);
      return { delivered: receipt.accepted, webhook_accepted: receipt.accepted, http_status: receipt.status };
    } catch (error) {
      await pool.query(`UPDATE mcp_event_delivery_attempts SET status=CASE WHEN attempt_count+1>=5 THEN 'failed' ELSE 'retry' END,lease_until=NULL,attempt_count=attempt_count+1,last_error_code=$3,next_attempt_at=NOW()+make_interval(secs=>LEAST(300,POWER(2,attempt_count+1)::int)),updated_at=NOW() WHERE subscription_id=$1 AND event_id=$2 AND status='delivering'`, [subscriptionId, eventId, error.message.slice(0, 80)]);
      return { delivered: false };
    }
  }
  async function deliverEvent(eventId) {
    const { rows } = await pool.query(`SELECT subscription_id,event_id FROM mcp_event_delivery_attempts WHERE event_id=$1
      AND (status IN ('pending','retry') OR (status='delivering' AND lease_until<=NOW()))
      AND next_attempt_at<=NOW() AND attempt_count<5`, [eventId]);
    return Promise.all(rows.map(row => deliverPending(row.subscription_id, row.event_id)));
  }
  async function nextRetry(eventId) {
    const { rows } = await pool.query(`SELECT MIN(CASE WHEN status='delivering' THEN lease_until ELSE next_attempt_at END) AS next_attempt_at
      FROM mcp_event_delivery_attempts WHERE event_id=$1 AND status IN ('pending','retry','delivering') AND attempt_count<5`, [eventId]);
    return rows[0]?.next_attempt_at ? new Date(rows[0].next_attempt_at) : null;
  }
  return { list: () => ({ events: eventCatalog() }), subscribe, unsubscribe, recordEvent, recordReadableResult, deliverPending, deliverEvent, nextRetry };
}

export async function startMcpEventDispatcher(pool, options = {}) {
  const service = createMcpEventService({ pool, ...options });
  const client = await pool.connect();
  const timers = new Set();
  const recordFailure = options.recordFailure ?? (record => console.warn(JSON.stringify(record)));
  const recoveryDelayMs = options.recoveryDelayMs ?? 5_000;
  let stopped = false;
  const schedule = (eventId, delay) => {
    if (stopped) return;
    const timer = setTimeout(() => { timers.delete(timer); void dispatch(eventId); }, Math.max(100, delay));
    timer.unref?.(); timers.add(timer);
  };
  const dispatch = async eventId => {
    try {
      await service.deliverEvent(eventId);
      const retryAt = await service.nextRetry(eventId);
      if (retryAt) schedule(eventId, retryAt.getTime() - Date.now());
    } catch {
      recordFailure({ component: 'mcp_event_dispatcher', code: 'dispatch_failed', event_id: eventId,
        recoverable: true, recorded_at: new Date().toISOString() });
      schedule(eventId, recoveryDelayMs);
    }
  };
  client.on('notification', message => { if (message.channel === 'mcp_event_ready') void dispatch(message.payload); });
  await client.query('LISTEN mcp_event_ready');
  const { rows } = await pool.query(`SELECT DISTINCT event_id FROM mcp_event_delivery_attempts
    WHERE (status IN ('pending','retry') OR (status='delivering' AND lease_until<=NOW())) AND attempt_count<5`);
  for (const row of rows) void dispatch(row.event_id);
  return async () => { stopped = true; for (const timer of timers) clearTimeout(timer); await client.query('UNLISTEN mcp_event_ready'); client.release(); };
}
