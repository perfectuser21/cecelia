import { AGENTS_CLEANUP_BUDGET_MS, cleanupAgentSession } from './openai-agents-cleanup.js';
import { configureWorkerTool, respondToWorkerTool } from './openai-agents-worker-tool.js';

const SESSION_URL = 'https://api.openai.com/v1/agents/sessions';
const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,128}$/;
const STREAM_LIMIT_BYTES = 2 * 1024 * 1024;
const TEXT_LIMIT_CHARS = 64 * 1024;
const SKILL_MAX_FILES = 100;
const SKILL_MAX_BYTES = 2 * 1024 * 1024;

function skillEnvironment(skill) {
  if (!skill || typeof skill !== 'object' || Array.isArray(skill)
      || Object.keys(skill).some(key => !['name', 'files'].includes(key))
      || typeof skill.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)
      || skill.name.length > 64 || !Array.isArray(skill.files)
      || skill.files.length === 0 || skill.files.length > SKILL_MAX_FILES) {
    throw new TypeError('无效的 Skill 包');
  }
  const paths = new Set();
  let bytes = 0;
  const files = skill.files.map(file => {
    if (!file || typeof file !== 'object' || Array.isArray(file)
        || Object.keys(file).some(key => !['path', 'content'].includes(key))
        || typeof file.path !== 'string' || file.path.length > 1024
        || typeof file.content !== 'string' || [...file.path].some(char => char === '\\' || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
        || file.path.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
      throw new TypeError('无效的 Skill 文件');
    }
    if (paths.has(file.path)) throw new TypeError('Skill 文件路径重复');
    paths.add(file.path);
    if (file.content.length > SKILL_MAX_BYTES - bytes) throw new TypeError('Skill 文件总大小超限');
    const data = Buffer.from(file.content, 'utf8');
    bytes += data.length;
    if (bytes > SKILL_MAX_BYTES) throw new TypeError('Skill 文件总大小超限');
    return { type: 'inline', path: `/workspace/capabilities/${skill.name}/${file.path}`, data: data.toString('base64') };
  });
  if (!paths.has('SKILL.md') || [...paths].some(path => {
    const segments = path.split('/');
    segments.pop();
    return segments.some((_, index) => paths.has(segments.slice(0, index + 1).join('/')));
  })) throw new TypeError('Skill 文件结构无效');
  return {
    type: 'openai_hosted', container_size: 'small', network: { access: 'disabled' },
    capability_directories: ['/workspace/capabilities'], files,
  };
}

const ERRORS = {
  AGENTS_TIMEOUT: [504, '等待 OpenAI Agent 完成超时'],
  AGENTS_CANCELLED: [409, 'OpenAI Agent 执行已由宿主取消'],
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

export function runOpenAIAgent(options) {
  return runAgent(options, { type: 'none' });
}

export function runOpenAIAgentWithSkill(options, skill) {
  return runAgent(options, skillEnvironment(skill));
}

async function runAgent({ apiKey, model, prompt, timeoutMs, cleanupDeadlineMs, signal: ownerSignal, fetchImpl = fetch, workerTool }, environment) {
  const tool = configureWorkerTool(workerTool);
  const deadlineSignal = AbortSignal.timeout(timeoutMs);
  const signal = ownerSignal ? AbortSignal.any([deadlineSignal, ownerSignal]) : deadlineSignal;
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
      body: JSON.stringify({ agent: { model, ...(tool ? { tools: [tool.definition] } : {}) }, environment, input: prompt, stream: true }),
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
        if (!tool) throw failure('AGENTS_ACTION_REQUIRED');
        await respondToWorkerTool({ tool, event, sessionId, turnId, fetchImpl, headers, root: SESSION_URL, signal });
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
      ? failure(ownerSignal?.aborted ? 'AGENTS_CANCELLED' : 'AGENTS_TIMEOUT')
      : failure(Object.hasOwn(ERRORS, cause?.code) ? cause.code : 'AGENTS_UPSTREAM_ERROR');
  }

  const cleanupBudget = cleanupDeadlineMs === undefined ? AGENTS_CLEANUP_BUDGET_MS : Math.min(AGENTS_CLEANUP_BUDGET_MS, cleanupDeadlineMs-Date.now());
  const cleanupStatus = sessionId && Number.isSafeInteger(cleanupBudget) && cleanupBudget>0
    ? await cleanupAgentSession(fetchImpl, headers, sessionId, turnId, Boolean(error), cleanupBudget) : 'unconfirmed';
  if (error) throw Object.assign(error, { sessionId, cleanupStatus });
  return { text, sessionId, cleanupStatus };
}
