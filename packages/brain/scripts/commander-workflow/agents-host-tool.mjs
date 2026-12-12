import { createHash } from 'node:crypto';
import { createHostToolCaller } from './skill-tools-mcp.mjs';

const name = /^[a-zA-Z0-9_-]{1,100}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => { throw Error('agents_host_tool_invalid'); };
const cancelled = signal => { if (signal?.aborted) throw Error('agents_host_tool_cancelled'); };

// Inputs are supplied by the frozen Activity runtime, not by the model or Notion.
export function bindAgentsHostTool({ binding, run, activity, assertOwner, now = Date.now },
  { makeCaller = createHostToolCaller } = {}) {
  const id = binding?.identity;
  const declared = activity?.capability_kinds;
  const matches = run?.contract?.activities?.filter(item => item.key === activity?.key);
  const kinds = matches?.length === 1 ? matches[0].acceptance?.document?.required_host_tools : undefined;
  if (!id || !run || !activity || binding.registered_only !== true
      || id.task_id !== run.task_id || id.run_id !== run.run_id
      || !/^[a-f0-9]{64}$/.test(run.definition_sha256 ?? '') || id.definition_sha256 !== run.definition_sha256
      || !/^[a-f0-9]{64}$/.test(id.action_id ?? '')
      || id.activity_key !== activity.key || binding.activity_key !== activity.key
      || !Array.isArray(matches) || matches.length !== 1
      || !Number.isSafeInteger(binding.deadline_ms) || binding.deadline_ms > run.deadline_ms
      || binding.deadline_ms <= now() || !Array.isArray(kinds) || !kinds.length
      || !Array.isArray(declared) || !Array.isArray(binding.kinds)
      || kinds.some(kind => !declared.includes(kind) || !binding.kinds.includes(kind))) {
    throw Error('agents_host_binding_invalid');
  }
  return createAgentsHostTool({ caller: makeCaller(binding), kinds, assertOwner });
}

// The caller is an already bound, frozen and journalled host-tool caller.
export function createAgentsHostTool({ caller, kinds, assertOwner }) {
  if (typeof caller?.call !== 'function' || typeof assertOwner !== 'function'
      || !Array.isArray(kinds) || !kinds.length || kinds.length > 32
      || kinds.some(kind => typeof kind !== 'string' || !name.test(kind)) || new Set(kinds).size !== kinds.length) invalid();
  const allowed = [...kinds];
  return {
    definition: { type: 'function', name: 'worker_tool', description: '调用当前运行已绑定的宿主业务工具。',
      parameters: { type: 'object', properties: { kind: { type: 'string', enum: allowed },
        args: { type: 'array', items: { type: 'string' }, maxItems: 64 } }, required: ['kind', 'args'], additionalProperties: false } },
    async invoke({ sessionId, turnId, callId, arguments: args, signal }) {
      if (![sessionId, turnId, callId].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value))
          || !object(args) || Object.keys(args).sort().join(',') !== 'args,kind' || !allowed.includes(args.kind)
          || !Array.isArray(args.args) || args.args.length > 64
          || args.args.some(value => typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 65536)
          || Buffer.byteLength(JSON.stringify(args)) > 262144) invalid();
      cancelled(signal); await assertOwner(); cancelled(signal);
      const action_name = 'api_' + createHash('sha256').update(JSON.stringify([sessionId, turnId, callId])).digest('hex');
      const result = await caller.call({ kind: args.kind, action_name, args: args.args }, { signal });
      cancelled(signal); await assertOwner(); cancelled(signal);
      return result;
    },
  };
}
