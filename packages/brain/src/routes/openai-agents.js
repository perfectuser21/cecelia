import { Router } from 'express';
import { internalAuthOrLoopback } from '../middleware/internal-auth.js';
import { runOpenAIAgent } from '../lib/openai-agents-client.js';

const MAX_PROMPT_CHARS = 20_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_IN_FLIGHT = 2;
const MODEL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const PUBLIC_ERRORS = Object.freeze({
  AGENTS_TIMEOUT: [504, 'OpenAI Agent 执行超时'],
  AGENTS_UPSTREAM_AUTH: [502, 'OpenAI 项目凭据未获 Agents API 调用权限'],
  AGENTS_UPSTREAM_RATE_LIMIT: [429, 'OpenAI Agents API 限流或额度不足'],
  AGENTS_UPSTREAM_ERROR: [502, 'OpenAI Agents API 请求失败'],
  AGENTS_INVALID_RESPONSE: [502, 'OpenAI Agent 未返回完整结果'],
  AGENTS_ACTION_REQUIRED: [502, '本入口不支持上游要求的工具或环境操作'],
  AGENTS_TURN_FAILED: [502, 'OpenAI Agent 未完成任务'],
});

function failure(res, status, code, message) {
  return res.status(status).json({ success: false, data: null, error: { code, message } });
}

function serviceConfig() {
  return {
    apiKey: process.env.OPENAI_AGENTS_API_KEY?.trim(),
    model: process.env.OPENAI_AGENTS_MODEL?.trim() || 'gpt-6-astra',
  };
}

export function createOpenAIAgentsRoutes({ runAgent = runOpenAIAgent, readConfig = serviceConfig } = {}) {
  const router = Router();
  let inFlight = 0;

  router.post('/run', internalAuthOrLoopback, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !['prompt', 'timeout_ms'].includes(key))) {
      return failure(res, 400, 'AGENTS_INVALID_INPUT', '请求只支持 prompt 和 timeout_ms');
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt || body.prompt.length > MAX_PROMPT_CHARS) {
      return failure(res, 400, 'AGENTS_INVALID_PROMPT', 'prompt 须为非空文本，最多 20000 字符');
    }
    const timeoutMs = body.timeout_ms === undefined ? DEFAULT_TIMEOUT_MS : body.timeout_ms;
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
      return failure(res, 400, 'AGENTS_INVALID_TIMEOUT', 'timeout_ms 须为 5000 至 120000 的整数');
    }

    const { apiKey, model } = readConfig();
    if (!apiKey || !MODEL_NAME.test(model)) {
      return failure(res, 503, 'AGENTS_NOT_CONFIGURED', 'Brain 尚未配置 Agents API 项目密钥或模型');
    }
    if (inFlight >= MAX_IN_FLIGHT) {
      return failure(res, 429, 'AGENTS_BUSY', 'Brain Agents API 并发已满');
    }

    inFlight += 1;
    try {
      const result = await runAgent({ apiKey, model, prompt, timeoutMs });
      return res.json({
        success: true,
        data: {
          provider: 'openai-agents-api',
          model,
          text: result.text,
          session_id: result.sessionId,
          cleanup_status: result.cleanupStatus,
        },
        error: null,
      });
    } catch (error) {
      const code = Object.hasOwn(PUBLIC_ERRORS, error?.code) ? error.code : 'AGENTS_UPSTREAM_ERROR';
      const [status, message] = PUBLIC_ERRORS[code];
      return failure(res, status, code, message);
    } finally {
      inFlight -= 1;
    }
  });
  return router;
}

export default createOpenAIAgentsRoutes();
