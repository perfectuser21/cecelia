import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const agentName = /^[a-z][a-z0-9_-]{0,63}$/;
const slotName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const modelName = /^[a-zA-Z0-9._/-]+$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = (re, value) => typeof value === 'string' && re.test(value);
const closed = (value, fields) => object(value) && Object.keys(value).every(k => fields.includes(k));
function requireBinding(ok, reason = 'invalid') {
  if (!ok) throw Error('foundation_agent_' + reason);
}

function validReview(value) {
  return value === undefined || (typeof value === 'string' && value.length <= 2048 && !!value.trim() && !value.includes('\0'));
}

function validateProfiles(agents) {
  requireBinding(object(agents));
  for (const [key, entry] of Object.entries(agents)) {
    requireBinding(matches(agentName,key) && closed(entry,['model','default_subagent_model','max_threads','instructions'])
      && matches(modelName,entry.model) && matches(modelName,entry.default_subagent_model)
      && Number.isSafeInteger(entry.max_threads) && entry.max_threads > 0
      && typeof entry.instructions === 'string' && entry.instructions.trim() && !entry.instructions.includes('\0'));
  }
}

function checkRef(name, agents) {
  requireBinding(matches(agentName,name));
  requireBinding(Object.hasOwn(agents,name),'missing_' + name);
}

function checkBinding(binding, agents, keys) {
  requireBinding(closed(binding,['agent','activities']));
  if (binding.agent !== undefined) checkRef(binding.agent,agents);
  if (binding.activities === undefined) return;
  requireBinding(object(binding.activities));
  for (const [slot,name] of Object.entries(binding.activities)) {
    requireBinding(matches(slotName,slot));
    if (keys) requireBinding(keys.includes(slot),'unknown_activity_' + slot);
    checkRef(name,agents);
  }
}

export function validateAgentSelection(selection, activityKeys) {
  requireBinding(closed(selection,['workflow','agent','activities','agents','catalog_sha256','review_instructions'])
    && validReview(selection.review_instructions) && matches(slotName,selection.workflow) && matches(/^[0-9a-f]{64}$/,selection.catalog_sha256)
    && Array.isArray(activityKeys) && object(selection.activities));
  const {agent,activities,agents} = selection;
  validateProfiles(agents);
  checkRef(agent,agents);
  checkBinding({activities},agents,activityKeys);
  requireBinding(Object.keys(agents).length === new Set([agent,...Object.values(activities)]).size);
  return selection;
}

// 仅缺少目录文件时沿用旧配置。一次读取只使用同一个文件句柄，避免跨版本混用。
function readCatalog(home) {
  const file = path.join(home,'workflow-agents.json');
  let fd;
  try {
    fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw Error('foundation_agent_catalog_unreadable');
  }
  try {
    const stat = fs.fstatSync(fd);
    requireBinding(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o022)
      && stat.size <= 1024 * 1024,'catalog_untrusted');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function selectWorkflowAgents(home, workflow, activityKeys) {
  const bytes = readCatalog(home);
  if (!bytes) return;
  let catalog;
  try { catalog = JSON.parse(bytes.toString('utf8')); }
  catch { throw Error('foundation_agent_catalog_invalid'); }
  requireBinding(closed(catalog,['schema_version','default','workflows','agents','review_instructions'])
    && validReview(catalog.review_instructions) && catalog.schema_version === 1 && object(catalog.workflows));
  validateProfiles(catalog.agents);
  checkRef(catalog.default,catalog.agents);
  for (const [key,binding] of Object.entries(catalog.workflows)) {
    requireBinding(matches(slotName,key));
    checkBinding(binding,catalog.agents);
  }
  const binding = Object.hasOwn(catalog.workflows,workflow) ? catalog.workflows[workflow] : {};
  const agent = binding.agent ?? catalog.default, activities = binding.activities ?? {};
  const used = new Set([agent,...Object.values(activities)]);
  return validateAgentSelection({
    workflow,agent,activities,agents:Object.fromEntries([...used].map(name=>[name,catalog.agents[name]])),
    ...(catalog.review_instructions === undefined ? {} : {review_instructions:catalog.review_instructions}),
    catalog_sha256:createHash('sha256').update(bytes).digest('hex')
  },activityKeys);
}
