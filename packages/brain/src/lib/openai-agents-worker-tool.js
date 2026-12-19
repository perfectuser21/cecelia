import { isDeepStrictEqual } from 'node:util';

const id = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_BYTES = 64 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => Object.assign(new Error('unsupported worker action'), { code: 'AGENTS_ACTION_REQUIRED' });

// Both the definition and executor come from the trusted worker, never from a task or model.
export function configureWorkerTool(tool) {
  if (tool === undefined) return null;
  if (!object(tool) || Object.keys(tool).sort().join(',') !== 'definition,invoke'
      || typeof tool.invoke !== 'function' || !object(tool.definition)
      || tool.definition.type !== 'function' || tool.definition.name !== 'worker_tool'
      || typeof tool.definition.description !== 'string' || !object(tool.definition.parameters)
      || Buffer.byteLength(JSON.stringify(tool.definition)) > MAX_BYTES) throw invalid();
  return { definition: structuredClone(tool.definition), invoke: tool.invoke, results: new Map() };
}

export async function respondToWorkerTool({ tool, event, sessionId, turnId, fetchImpl, headers, root, signal }) {
  if (!tool || !sessionId || !turnId || event.session?.id !== sessionId
      || !Array.isArray(event.session.required_actions) || event.session.required_actions.length !== 1) throw invalid();
  const requested = event.session.required_actions[0];
  if (requested?.type !== 'function_call' || requested.name !== tool.definition.name
      || requested.turn_id !== turnId || !id.test(requested.call_id ?? '') || !object(requested.arguments)
      || Buffer.byteLength(JSON.stringify(requested.arguments)) > MAX_BYTES) throw invalid();
  const response = await fetchImpl(`${root}/${sessionId}`, { headers, redirect: 'error', signal });
  if (!response.ok) throw invalid();
  const current = await response.json();
  if (current?.id !== sessionId || !Array.isArray(current.required_actions)
      || current.required_actions.length !== 1 || !isDeepStrictEqual(current.required_actions[0], requested)) throw invalid();
  let prior = tool.results.get(requested.call_id);
  if (prior && !isDeepStrictEqual(prior.arguments, requested.arguments)) throw invalid();
  if (!prior) {
    if (tool.results.size >= 32) throw invalid();
    if (signal.aborted) throw invalid();
    // The bound executor must itself persist its call ID before a side effect.
    const result = await tool.invoke({ sessionId, turnId, callId: requested.call_id, arguments: requested.arguments, signal });
    if (signal.aborted) throw invalid();
    const output = JSON.stringify(result);
    if (typeof output !== 'string' || Buffer.byteLength(output) > MAX_BYTES) throw invalid();
    prior = { arguments: structuredClone(requested.arguments), output };
    tool.results.set(requested.call_id, prior);
  }
  const posted = await fetchImpl(`${root}/${sessionId}/events`, {
    method: 'POST', headers, redirect: 'error', signal,
    body: JSON.stringify({ events: [{ type: 'agent.session.input.tool_result', turn_id: turnId,
      call_id: requested.call_id, success: true, output: prior.output }] }),
  });
  if (!posted.ok) throw invalid();
}
