import fs from 'node:fs';
import path from 'node:path';

const readableId = value => typeof value === 'string' && value.length > 0;
const activityKey = /^[a-zA-Z0-9_.-]{1,100}$/;

function requireEvidence(condition, reason) {
  if (condition) return;
  const code = `workflow_delegation_${reason}`;
  throw Object.assign(new Error(code), {code});
}

function pinnedPath(value) {
  requireEvidence(typeof value === 'string' && path.isAbsolute(value), 'invalid_skill_path');
  try {
    return {given:path.normalize(value), real:fs.realpathSync(value)};
  } catch {
    requireEvidence(false, 'invalid_skill_path');
  }
}

function readPaths(item) {
  if (item?.type !== 'commandExecution' || item.status !== 'completed' || item.exitCode !== 0 ||
      !Array.isArray(item.commandActions)) {
    return new Set();
  }

  return new Set(item.commandActions
    .filter(action => action?.type === 'read' && typeof action.path === 'string' && path.isAbsolute(action.path))
    .map(action => path.normalize(action.path)));
}

const hasPath = (paths, skill) => paths.has(skill.given) || paths.has(skill.real);

/**
 * Validate Codex app-server telemetry collected from the launcher-owned stdout pipe.
 * This proves delegation, successful Skill reads, and turn completion. It does
 * not prove the workflow's business results.
 */
export function verifyNativeWorkflowDelegation({
  rootThreadId, rootTurnId, workflowSkillPath, activities, notifications,
}) {
  requireEvidence(readableId(rootThreadId) && readableId(rootTurnId) && Array.isArray(notifications) &&
    Array.isArray(activities) && activities.length > 0 &&
    activities.every(activity => typeof activity?.key === 'string' && activityKey.test(activity.key) &&
      activity.key !== '.' && activity.key !== '..') &&
    new Set(activities.map(activity => activity.key)).size === activities.length, 'invalid_input');

  const workflowSkill = pinnedPath(workflowSkillPath);
  const expected = activities.map(activity => ({key:activity.key, skill:pinnedPath(activity.skillPath)}));
  requireEvidence(new Set([workflowSkill.real, ...expected.map(activity => activity.skill.real)]).size ===
    expected.length + 1, 'invalid_skill_path');

  const completed = [];
  const seenChildThreads = new Set();
  let active;
  let workflowSkillRead = false;
  let rootCompleted = false;

  function finishChild() {
    if(!active.turnCompleted||!active.parentCompleted)return;
    completed.push({key:active.key,threadId:active.threadId,skillRead:true});
    active=undefined;
  }

  for (const event of notifications) {
    const params = event?.params;
    if (!params) continue;
    const {threadId,turnId,item} = params;
    if (event.method === 'turn/completed') {
      if (threadId === rootThreadId && params.turn?.id === rootTurnId) {
        requireEvidence(!rootCompleted && params.turn.status === 'completed', 'root_turn_failed');
        requireEvidence(!active && completed.length === expected.length, 'incomplete');
        rootCompleted = true;
      } else if (active && threadId === active.threadId) {
        requireEvidence(!active.turnCompleted && params.turn?.status === 'completed', 'child_turn_failed');
        requireEvidence(active.readTurnId === params.turn.id, 'activity_skill_unread');
        active.turnCompleted = true;
        finishChild();
      }
      continue;
    }
    if (event.method !== 'item/completed') continue;

    if (item?.type === 'subAgentActivity') {
      if (seenChildThreads.has(threadId) && item.kind === 'started') {
        requireEvidence(false, 'nested_child');
      }
      if (threadId !== rootThreadId) continue;
      requireEvidence(turnId === rootTurnId && !rootCompleted, 'child_scope');
      if (item.kind === 'started') {
        requireEvidence(workflowSkillRead, 'workflow_skill_unread');
        const activity = expected[completed.length];
        requireEvidence(!active && activity && item.agentPath === `/root/${activity.key}` &&
          readableId(item.agentThreadId) && item.agentThreadId !== rootThreadId &&
          !seenChildThreads.has(item.agentThreadId), 'child_order');
        seenChildThreads.add(item.agentThreadId);
        active = {...activity,threadId:item.agentThreadId,readTurnId:null,turnCompleted:false,parentCompleted:false};
      } else if (item.kind === 'completed') {
        requireEvidence(active && !active.parentCompleted && item.agentPath === `/root/${active.key}` &&
          item.agentThreadId === active.threadId, 'child_order');
        requireEvidence(active.readTurnId, 'activity_skill_unread');
        active.parentCompleted = true;
        finishChild();
      } else if (item.kind === 'interrupted') {
        requireEvidence(false, 'child_turn_failed');
      }
      continue;
    }

    if (item?.type !== 'commandExecution') continue;
    const paths = readPaths(item);
    if (threadId === rootThreadId && turnId === rootTurnId && !rootCompleted) {
      requireEvidence(!expected.some(activity => hasPath(paths, activity.skill)), 'wrong_skill');
      if (hasPath(paths, workflowSkill)) workflowSkillRead = true;
    } else if (active && threadId === active.threadId && !active.turnCompleted && !active.parentCompleted) {
      requireEvidence(!hasPath(paths, workflowSkill) &&
        !expected.some(activity => activity.key !== active.key && hasPath(paths, activity.skill)), 'wrong_skill');
      if (hasPath(paths, active.skill)) {
        requireEvidence(readableId(turnId) && (!active.readTurnId || active.readTurnId === turnId), 'child_scope');
        active.readTurnId = turnId;
      }
    }
  }

  requireEvidence(rootCompleted, 'root_turn_missing');
  return {rootThreadId,rootTurnId,workflowSkillRead:true,activities:completed,terminalStatus:'completed'};
}
