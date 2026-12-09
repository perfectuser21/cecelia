import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { durableWrite } from '../../src/orchestrator/activity-supervisor.js';
import { createHostToolCaller, prepareHostTools } from './skill-tools-mcp.mjs';
import { registeredImageContent } from './registered-image.mjs';

const toolName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const activityName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const orderedKeys = value => Object.keys(value).sort().join(',');
const denied = errorMessage => ({ success: false, errorMessage });

function assertConfig(condition) {
  if (!condition) throw Error('workflow_host_tool_binding_invalid');
}

function toolInputSchema(kinds) {
  return {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: [...kinds] },
      args: { type: 'array', items: { type: 'string' }, maxItems: 64 },
    },
    required: ['kind', 'args'],
    additionalProperties: false,
  };
}

function validArgs(args) {
  return Array.isArray(args) && args.length <= 64 && Array.from(args).every(arg =>
    typeof arg === 'string' && !arg.includes('\0') && Buffer.byteLength(arg) <= 65536);
}

// Accept only the grant from the launcher's native scope gate. Host paths, identity,
// supported operations and ownership checks all come from the caller's trusted config.
export function createDelegatedHostToolAuthority({ namespace, description, tools, activities, assertOwnership, persistBinding=false }) {
  assertConfig(typeof namespace === 'string' && toolName.test(namespace) && nonempty(description)
    && Array.isArray(tools) && tools.length > 0 && tools.length <= 100
    && Array.isArray(activities) && activities.length > 0
    && (assertOwnership === undefined || typeof assertOwnership === 'function'));
  const specs = new Map();
  for (const tool of tools) {
    assertConfig(object(tool) && typeof tool.name === 'string' && toolName.test(tool.name)
      && nonempty(tool.description) && !specs.has(tool.name));
    specs.set(tool.name, { name: tool.name, description: tool.description, kinds: new Set() });
  }

  const callers = new Map();
  const roster = activities.map(activity => {
    assertConfig(object(activity) && typeof activity.key === 'string' && activityName.test(activity.key)
      && object(activity.tools) && !callers.has(activity.key));
    const { key } = activity;
    const permissions = new Map();
    const pairs = Object.entries(activity.tools);
    const binding = pairs.length > 0 && object(activity.host)
      ? prepareHostTools({ ...structuredClone(activity.host), activityKey: key }) : null;
    assertConfig(pairs.length === 0 ? activity.host === undefined : binding !== null);
    if (binding) {
      assertConfig(binding.directory.startsWith(binding.cwd+path.sep));
      if(persistBinding) {
        assertConfig(path.basename(binding.directory)==='host-tools');
        fs.mkdirSync(binding.directory,{mode:0o700});
        durableWrite(path.join(path.dirname(binding.directory),'host-tools-binding.json'),binding);
      }
    }
    for (const [name, kinds] of pairs) {
      assertConfig(specs.has(name) && Array.isArray(kinds) && kinds.length > 0
        && new Set(kinds).size === kinds.length && Array.from(kinds).every(kind => binding.kinds.includes(kind)));
      permissions.set(name, new Set(kinds));
      kinds.forEach(kind => specs.get(name).kinds.add(kind));
    }
    callers.set(key, { permissions, ...(binding && { binding, caller: createHostToolCaller(binding) }) });
    return { key, tools: [...permissions.keys()] };
  });
  assertConfig([...specs.values()].every(spec => spec.kinds.size > 0));

  async function executeAuthorizedTool(grant, { signal, deadlineMs } = {}) {
    if (!object(grant) || orderedKeys(grant) !== 'activityKey,arguments,callId,status,threadId,tool,turnId'
      || grant.status !== 'authorized' || ![grant.threadId, grant.turnId, grant.callId].every(nonempty)
      || Buffer.byteLength(grant.callId) > 1024) return denied('workflow_tool_not_authorized');

    const activity = callers.get(grant.activityKey);
    const kinds = activity?.permissions.get(grant.tool);
    if (!kinds) return denied('workflow_tool_not_authorized');
    const input = grant.arguments;
    if (!object(input) || orderedKeys(input) !== 'args,kind' || !kinds.has(input.kind) || !validArgs(input.args)) {
      return denied('host_tool_request_invalid');
    }
    const action = createHash('sha256').update(grant.callId).digest('hex');
    const request = { kind: input.kind, args: [...input.args], action_name: 'native-' + action };
    if (Buffer.byteLength(JSON.stringify(request)) > 262144) return denied('host_tool_request_invalid');

    signal?.throwIfAborted();
    await assertOwnership?.({ activityKey: grant.activityKey, signal, deadlineMs });
    const response = await activity.caller.call(request, { signal });
    const [image] = registeredImageContent(activity.binding, response);
    const { state, exit_code, output, evidence_ref } = response;
    return { success: true, structuredContent: {
      state, exit_code, output, evidence_ref: path.relative(activity.binding.cwd,evidence_ref),
    }, ...(image && { image }) };
  }

  return {
    namespace, description, activities: roster, executeAuthorizedTool,
    tools: [...specs.values()].map(spec => ({
      name: spec.name, description: spec.description, inputSchema: toolInputSchema(spec.kinds),
    })),
  };
}
