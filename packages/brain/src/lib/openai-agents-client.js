const SESSION_URL = 'https://api.openai.com/v1/agents/sessions';
const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,128}$/;
const STREAM_LIMIT_BYTES = 2 * 1024 * 1024;
const TEXT_LIMIT_CHARS = 64 * 1024;
const CLEANUP_TIMEOUT_MS = 5_000;

const ERRORS = {
  AGENTS_TIMEOUT: [504, '等待 OpenAI Agent 完成超时'],
  AGENTS_UPSTREAM_AUTH: [502, 'OpenAI 拒绝了 Brain 的 Agents API 凭据或访问权限'],
  AGENTS_UPSTREAM_RATE_LIMIT: [429, 'OpenAI Agents API 请求受限'],
  AGENTS_UPSTREAM_ERROR: [502, '无法调用 OpenAI Agents API'],
  AGENTS_INVALID_RESPONSE: [502, 'OpenAI Agent 未返回有效的完整回执'],
  AGENTS_ACTION_REQUIRED: [502, 'OpenAI Agent 请求了当前执行入口不支持的操作'],
  AGENTS_TURN_FAILED: [502, 'OpenAI Agent 回合未成功完成'],
};

function failure(code) {
  const [status, message] = ERRORS[code];
  return Object.assign(new Error(message), { code, status });
}

function httpError(status) {
  if (status === 401 || status === 403) return failure('AGENTS_UPSTREAM_AUTH');
  if (status === 429) return failure('AGENTS_UPSTREAM_RATE_LIMIT');
  return failure('AGENTS_UPSTREAM_ERROR');
}

function eventData(frame) {
  const data = frame.split(/\r\n|\n|\r/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n');
  if (!data || data === '[DONE]') return null;
  try {
    const event = JSON.parse(data);
    if (typeof event?.type === 'string') return event;
  } catch {
    // The raw frame may include prompt or account data and must not enter errors.
  }
  throw failure('AGENTS_INVALID_RESPONSE');
}

async function* readEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > STREAM_LIMIT_BYTES) throw failure('AGENTS_INVALID_RESPONSE');
      try {
        buffer += decoder.decode(value, { stream: true });
      } catch {
        throw failure('AGENTS_INVALID_RESPONSE');
      }
      for (let separator; (separator = /\r\n\r\n|\n\n|\r\r/.exec(buffer));) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        const event = eventData(frame);
        if (event) yield event;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function recordText(parts, event) {
  const outputIndex = event.output_index;
  const contentIndex = event.content_index;
  if (typeof event.item_id !== 'string' || !Number.isInteger(outputIndex) || outputIndex < 0
      || !Number.isInteger(contentIndex) || contentIndex < 0
      || typeof event.text !== 'string' || event.text.length > TEXT_LIMIT_CHARS) {
    throw failure('AGENTS_INVALID_RESPONSE');
  }
  const latestOutput = parts[0]?.outputIndex ?? -1;
  if (outputIndex < latestOutput) return;
  if (outputIndex > latestOutput) parts.length = 0;
  const otherParts = parts.findIndex(part => part.contentIndex === contentIndex);
  if (otherParts !== -1) parts.splice(otherParts, 1);
  parts.push({ outputIndex, contentIndex, text: event.text });
}

async function deleteSession(fetchImpl, headers, sessionId) {
  try {
    const response = await fetchImpl(`${SESSION_URL}/${sessionId}`, {
      method: 'DELETE',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok ? 'deleted' : 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

export async function runOpenAIAgent({ apiKey, model, prompt, timeoutMs, fetchImpl = fetch }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'OpenAI-Beta': 'agents=v1',
    'Content-Type': 'application/json',
  };
  const parts = [];
  let sessionId;
  let turnId;
  let text;
  let error;
  try {
    const response = await fetchImpl(SESSION_URL, {
      method: 'POST',
      headers: { ...headers, Accept: 'text/event-stream' },
      body: JSON.stringify({ agent: { model }, environment: { type: 'none' }, input: prompt, stream: true }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw httpError(response.status);
    }
    if (!response.body) throw failure('AGENTS_INVALID_RESPONSE');

    for await (const event of readEvents(response.body)) {
      if (event.type === 'agent.session.created') {
        const id = event.session?.id;
        if (!SESSION_ID.test(typeof id === 'string' ? id : '') || (sessionId && id !== sessionId)) {
          throw failure('AGENTS_INVALID_RESPONSE');
        }
        sessionId = id;
      }
      if (event.session_id != null && event.session_id !== sessionId) {
        throw failure('AGENTS_INVALID_RESPONSE');
      }
      if (event.type === 'agent.session.requires_action' || event.type === 'agent.session.action_required') {
        throw failure('AGENTS_ACTION_REQUIRED');
      }
      if (['error', 'agent.session.failed', 'agent.session.environment.failed'].includes(event.type)) {
        throw failure('AGENTS_TURN_FAILED');
      }
      if (event.type === 'agent.session.turn.created' && event.turn?.subagent_id === null) {
        if (typeof event.turn.id !== 'string' || !event.turn.id || (turnId && turnId !== event.turn.id)) {
          throw failure('AGENTS_INVALID_RESPONSE');
        }
        turnId = event.turn.id;
      }
      if (!turnId) continue;
      if (event.type === 'agent.session.turn.output_text.done' && event.turn_id === turnId) {
        recordText(parts, event);
      }
      if (event.turn?.id === turnId && event.turn.subagent_id === null) {
        if (['agent.session.turn.failed', 'agent.session.turn.cancelled'].includes(event.type)) {
          throw failure('AGENTS_TURN_FAILED');
        }
        if (event.type === 'agent.session.turn.completed' && event.turn.status === 'completed') {
          text = parts.sort((a, b) => a.contentIndex - b.contentIndex).map(part => part.text).join('').trim();
          break;
        }
      }
    }
    if (!sessionId || !text || text.length > TEXT_LIMIT_CHARS) throw failure('AGENTS_INVALID_RESPONSE');
  } catch (cause) {
    error = signal.aborted
      ? failure('AGENTS_TIMEOUT')
      : failure(Object.hasOwn(ERRORS, cause?.code) ? cause.code : 'AGENTS_UPSTREAM_ERROR');
  }

  const cleanupStatus = sessionId ? await deleteSession(fetchImpl, headers, sessionId) : 'unconfirmed';
  if (error) throw Object.assign(error, { sessionId, cleanupStatus });
  return { text, sessionId, cleanupStatus };
}
