import { HOST_IDS } from './host-probes.mjs';

const API = 'https://api.openai.com/v1/agents/sessions';
const TOOL = 'read_host_resources';
const APPLY = 'apply_approved_file_action';

function validSessionId(value) {
  return typeof value === 'string' && /^sess_[a-zA-Z0-9_-]+$/.test(value);
}

async function* events(body) {
  let buffer = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    for (let cut; (cut = buffer.indexOf('\n')) !== -1;) {
      const line = buffer.slice(0, cut).trimEnd();
      buffer = buffer.slice(cut + 1);
      if (line.startsWith('data: {')) yield JSON.parse(line.slice(6));
    }
  }
}

export async function assessFleet({ snapshots, apiKey, approvedActions = new Map(), fetchImpl = fetch }) {
  if (!apiKey) throw new Error('缺少执行器的项目 API 密钥');
  const byId = new Map(snapshots.map(snapshot => [snapshot.hostId, snapshot]));
  if (snapshots.length !== HOST_IDS.length || HOST_IDS.some(id => !byId.has(id))) {
    throw new Error('主机采样集合与登记范围不符');
  }

  const headers = {
    Authorization: 'Bearer ' + apiKey,
    'OpenAI-Beta': 'agents=v1',
    'Content-Type': 'application/json',
  };
  const deadline = AbortSignal.timeout(90_000);
  async function request(url, method = 'GET', body) {
    const response = await fetchImpl(url, {
      method, headers, signal: deadline,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Agents API ${method} HTTP ${response.status}`);
    return response;
  }

  let sessionId;
  let sessionCleanup = 'unconfirmed';
  let report = '';
  let completed = false;
  const delivered = new Map();
  const verifiedHosts = new Set();
  const actionReceipts = new Map();
  const callableActions = [...approvedActions.keys()];
  try {
    const response = await request(API, 'POST', {
      agent: {
        model: 'gpt-6-astra',
        instructions: [
          '你负责四台主机的资源巡检。必须对输入的每个 host_id 分别调用 read_host_resources，拿齐四台回执。',
          '依据采样分别写内存、系统盘风险和下一步建议，标出离线目标及缺失指标。内存占用不等于磁盘占用。',
          '只对明确提供的本地批准项调用处置工具。动作完成后报告精确回执。没有操作回执时不得声称已删除、归档或重启。',
        ].join('\n'),
        tools: [{
          type: 'function',
          name: TOOL,
          description: '取得执行器已经在指定主机采样的结构化指标。',
          parameters: {
            type: 'object',
            properties: { host_id: { type: 'string', enum: HOST_IDS } },
            required: ['host_id'],
            additionalProperties: false,
          },
        }, ...(!callableActions.length ? [] : [{
          type: 'function', name: APPLY,
          description: '执行一个已经由 Mac 上的操作者精确批准的文件处置。',
          parameters: { type: 'object', properties: { action_id: { type: 'string', enum: callableActions } }, required: ['action_id'], additionalProperties: false },
        }]), { type: 'programmatic_tool_calling', enabled: false }],
      },
      environment: { type: 'none' },
      input: `巡检这四台主机并用简体中文给出简短报告：${HOST_IDS.join(', ')}。${callableActions.length ? '读完全部机器后，完成已批准的处置 ' + callableActions.join(', ') : ''}`,
      stream: true,
    });

    for await (const event of events(response.body)) {
      const id = event.session_id ?? event.session?.id;
      if (id && validSessionId(id)) sessionId = id;
      if (event.type === 'agent.session.requires_action') {
        if (!sessionId) throw new Error('工具请求缺少会话 ID');
        const session = event.session?.required_actions
          ? event.session
          : await (await request(API + '/' + sessionId)).json();
        const results = [];
        for (const call of session.required_actions ?? []) {
          if (call.type !== 'function_call' || delivered.has(call.call_id)) continue;
          if (delivered.size + results.length >= 12) throw new Error('Agent 工具调用超出上限');
          const snapshot = call.name === TOOL && byId.get(call.arguments?.host_id);
          const result = {
            type: 'agent.session.input.tool_result',
            turn_id: call.turn_id,
            call_id: call.call_id,
          };
          let output = snapshot;
          if (call.name === APPLY && verifiedHosts.size === HOST_IDS.length && byId.get('studio')?.status === 'ok') {
            const actionId = call.arguments?.action_id;
            const apply = approvedActions.get(actionId);
            if (apply) {
              if (!actionReceipts.has(actionId)) {
                try {
                  actionReceipts.set(actionId, { actionId, ...(await apply()) });
                } catch {
                  actionReceipts.set(actionId, { actionId, status: 'failed' });
                }
              }
              output = actionReceipts.get(actionId);
            }
          }
          results.push({
            result: output && output.status !== 'failed'
              ? { ...result, success: true, output: JSON.stringify(output) }
              : { ...result, success: false, error: '指定的动作失败或不在批准范围。' },
            hostId: snapshot?.hostId,
          });
        }
        if (results.length) {
          await request(API + '/' + sessionId + '/events', 'POST', { events: results.map(x => x.result) });
          for (const { result, hostId } of results) {
            delivered.set(result.call_id, hostId);
            if (hostId) verifiedHosts.add(hostId);
          }
        }
      }
      if (event.type === 'agent.session.turn.output_text.done' && typeof event.text === 'string') {
        report = event.text;
      }
      if (event.type === 'agent.session.turn.completed') {
        completed = true;
        break;
      }
      if (/(?:turn|session)\.(failed|cancelled)$/.test(event.type ?? '')) {
        throw new Error('Agent 运行失败');
      }
    }

    if (!completed || !report.trim() || verifiedHosts.size !== HOST_IDS.length) {
      throw new Error('未收到覆盖四台主机的完整 Agent 报告');
    }
  } catch (error) {
    error.appliedActions = [...actionReceipts.values()];
    throw error;
  } finally {
    if (sessionId) {
      try {
        const result = await fetchImpl(API + '/' + sessionId, {
          method: 'DELETE', headers, signal: AbortSignal.timeout(8_000),
        });
        if (result.ok) sessionCleanup = 'deleted';
      } catch {
        // The task receipt distinguishes a report from cleanup confirmation.
      }
    }
  }
  return { report, hostsRead: [...verifiedHosts], sessionCleanup, actions: [...actionReceipts.values()] };
}
