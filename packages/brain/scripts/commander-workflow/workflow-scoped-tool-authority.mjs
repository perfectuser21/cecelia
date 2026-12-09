import { realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const namedKey = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const text = value => typeof value === 'string' && value.length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const denied = reason => ({ status: 'denied', reason });

function freezeRoster(activities) {
  if (!Array.isArray(activities) || !activities.length) throw new Error('workflow_tool_roster_invalid');
  const keys = new Set();
  return activities.map(({ key, skillPath, tools }) => {
    if (!text(key) || !namedKey.test(key) || keys.has(key) || !text(skillPath) || !path.isAbsolute(skillPath)
      || !Array.isArray(tools) || tools.some(tool => !text(tool)) || new Set(tools).size !== tools.length) {
      throw new Error('workflow_tool_activity_invalid');
    }
    keys.add(key);
    return { key, skillPath: realpathSync(skillPath), tools: new Set(tools) };
  });
}

function isSkillRead(item, skillPath) {
  return item.exitCode === 0 && Array.isArray(item.commandActions)
    && item.commandActions.some(action => {
      if (action?.type !== 'read' || !text(action.path) || !path.isAbsolute(action.path)) return false;
      try { return realpathSync(action.path) === skillPath; } catch { return false; }
    });
}

// Only the launcher's authenticated native stream may call observe. MCP metadata alone never grants authority.
export function createWorkflowScopedToolAuthority({
  parentThreadId, parentTurnId, workflowSkillPath, serverName, dynamicNamespace = null, activities,
}) {
  if (![parentThreadId, parentTurnId, workflowSkillPath, serverName].every(text)
    || !path.isAbsolute(workflowSkillPath) || (dynamicNamespace !== null && !text(dynamicNamespace))) {
    throw new Error('workflow_tool_identity_invalid');
  }
  const workflowSkill = realpathSync(workflowSkillPath);
  const roster = freezeRoster(activities);
  const usedChildren = new Set();
  const observedCalls = new Map();
  const closedCalls = new Set();
  let next = 0;
  let active;
  let stopped = false;
  let workflowRead = false;

  function stop() {
    stopped = true;
    observedCalls.clear();
  }
  function closeChildCalls() {
    for (const id of observedCalls.keys()) closedCalls.add(id);
    observedCalls.clear();
    if(active.ended&&active.parentCompleted){next+=1;active=undefined;}
  }

  function childEvent(params, item) {
    const fromParent = params.threadId === parentThreadId && params.turnId === parentTurnId;
    const { agentThreadId, agentPath } = item;
    if (item.kind === 'started') {
      const expected = roster[next];
      if (!fromParent || !workflowRead || active || !expected || agentPath !== '/root/' + expected.key
        || !text(agentThreadId) || agentThreadId === parentThreadId || usedChildren.has(agentThreadId)) {
        stop();
        return;
      }
      usedChildren.add(agentThreadId);
      active = { permission: expected, threadId: agentThreadId, turnId: null, read: false, ended: false, parentCompleted:false };
    } else if (item.kind === 'completed' && fromParent) {
      if (!active || active.parentCompleted || !active.read || agentThreadId !== active.threadId
        || agentPath !== '/root/' + active.permission.key) {
        stop();
        return;
      }
      active.parentCompleted=true;
      closeChildCalls();
    } else if(item.kind==='interrupted'&&fromParent) {
      stop();
    }
  }

  function observe({ method, params } = {}) {
    if (stopped || !object(params)) return;
    const { item, turn, threadId, turnId } = params;
    if (method === 'item/completed' && item?.type === 'subAgentActivity') {
      childEvent(params, item);
      return;
    }
    if (method === 'turn/completed' && threadId === parentThreadId && turn?.id === parentTurnId) {
      stop();
      return;
    }
    if (method === 'item/completed' && threadId === parentThreadId && turnId === parentTurnId
      && item?.type === 'commandExecution' && isSkillRead(item, workflowSkill)) {
      workflowRead = true;
      return;
    }
    if (!active || threadId !== active.threadId || active.ended) return;
    if (method === 'turn/started') {
      if (active.turnId !== null || !text(turn?.id)) stop();
      else active.turnId = turn.id;
      return;
    }
    if (method === 'turn/completed' && active.turnId === turn?.id) {
      active.ended = true;
      if (turn.status !== 'completed') stop();
      else closeChildCalls();
      return;
    }
    if(active.parentCompleted) return;
    if (active.turnId === null || turnId !== active.turnId) return;
    if (method === 'item/completed' && item?.type === 'commandExecution' && isSkillRead(item, active.permission.skillPath)) {
      active.read = true;
    } else if (['mcpToolCall', 'dynamicToolCall'].includes(item?.type) && text(item.id)) {
      if (closedCalls.has(item.id)) return;
      if (method === 'item/completed' || (method === 'item/started' && observedCalls.has(item.id))) {
        observedCalls.delete(item.id);
        closedCalls.add(item.id);
      } else if (method === 'item/started') {
        const endpointMatches = item.type === 'mcpToolCall' ? item.server === serverName
          : (item.namespace ?? null) === dynamicNamespace;
        observedCalls.set(item.id, {
          eligible: active.read && item.status === 'inProgress' && endpointMatches
            && active.permission.tools.has(item.tool) && object(item.arguments),
          transport: item.type, tool: item.tool, arguments: structuredClone(item.arguments),
        });
      }
    }
  }

  function consumeBinding({ threadId, turnId, callId, tool, args, transport }) {
    if (stopped || !active || active.ended || active.parentCompleted || active.turnId === null || !text(callId)) return denied('inactive');
    if (threadId !== active.threadId || turnId !== active.turnId) return denied('identity_mismatch');
    if (!active.permission.tools.has(tool) || !object(args)) return denied('tool_not_allowed');
    if (closedCalls.has(callId)) return denied('call_closed');
    const event = observedCalls.get(callId);
    if (!event) return { status: 'notObserved', reason: 'waiting_for_native_tool_start' };
    if (!event.eligible || event.transport !== transport || event.tool !== tool || !isDeepStrictEqual(event.arguments, args)) {
      return denied('native_tool_mismatch');
    }
    observedCalls.delete(callId);
    closedCalls.add(callId);
    return { status: 'authorized', activityKey: active.permission.key, threadId, turnId,
      callId, tool, arguments: event.arguments };
  }

  function consume(params) {
    const meta = params?._meta;
    const rawTurn = meta?.['x-codex-turn-metadata'];
    if (!rawTurn || rawTurn.thread_id !== meta.threadId
      || meta.sessionId !== parentThreadId || rawTurn.session_id !== parentThreadId) return denied('identity_mismatch');
    return consumeBinding({ threadId: meta.threadId, turnId: rawTurn.turn_id,
      callId: meta.callId, tool: params.name, args: params.arguments, transport: 'mcpToolCall' });
  }

  // Only the launcher forwards item/tool/call from its native app-server stream to this entry.
  function consumeDynamic(params) {
    if (!object(params) || (params.namespace ?? null) !== dynamicNamespace) return denied('endpoint_mismatch');
    return consumeBinding({ threadId: params.threadId, turnId: params.turnId,
      callId: params.callId, tool: params.tool, args: params.arguments, transport: 'dynamicToolCall' });
  }

  return { observe, consume, consumeDynamic };
}
