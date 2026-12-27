'use strict';

const { createHmac } = require('node:crypto');
const { codingBaseBranch, supportsProtectedShipping, resolveRegisteredWorkerBaseBranch } = require('./managed-coding-repositories.cjs');

const PRIMARY_CODING_WORKER = 'us-mac-m4';
const CODING_START_FIELDS = 'account_id,branch,machine_id,repo,request_nonce,run_id,task_id';
const CODING_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function readRegisteredWorkerBaseBranch(repo) {
  const fs = require('node:fs');
  const file = '/usr/local/etc/cecelia/poteto-runner.json';
  try {
    require('./coding-runner.cjs').requireProtectedParents(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) || stat.nlink !== 1 || stat.size > 16384) return null;
      return resolveRegisteredWorkerBaseBranch(JSON.parse(fs.readFileSync(fd,'utf8')), repo);
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function validCodingStart(input, registeredBaseBranch = readRegisteredWorkerBaseBranch) {
  return Object.keys(input).sort().join(',') === CODING_START_FIELDS
    && Object.values(input).every(value => typeof value === 'string')
    && input.machine_id === PRIMARY_CODING_WORKER
    && Boolean(codingBaseBranch(input.repo) || (input.account_id === 'team6' && registeredBaseBranch(input.repo)))
    && /^cp-[A-Za-z0-9_-]{1,120}$/.test(input.branch)
    && /^team[1-6]$/.test(input.account_id)
    && [input.task_id, input.run_id, input.request_nonce].every(value => CODING_UUID.test(value));
}

function validCodingShipping(input) {
  if (!input) return false;
  const { pr, head, base, ...launch } = input;
  return supportsProtectedShipping(launch.repo) && launch.account_id === 'team6' && validCodingStart(launch)
    && [base, head].every(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha))
    && base !== head && Number.isSafeInteger(pr) && pr > 0;
}

// The Fleet server authenticates the caller before this handler reads a body.
async function handleCodingRequest(request, response, { readJson, writeJson, token, machineId, runner, action }) {
  if (request.method !== 'POST') {
    writeJson(response, 405, { error: 'method_not_allowed' });
    return;
  }
  const method = action === 'shipping' ? 'inspectShipping' : action;
  if (machineId !== PRIMARY_CODING_WORKER || typeof runner?.[method] !== 'function') {
    writeJson(response, 503, { error: 'coding_runner_unavailable' });
    return;
  }
  try {
    const identity = await readJson(request, 4096);
    const readMetrics = action === 'inspect' && identity?.read_metrics === true;
    if (readMetrics) delete identity.read_metrics;
    const valid = action === 'shipping' ? validCodingShipping(identity) : validCodingStart(identity);
    if (!valid) {
      writeJson(response, 400, { error: 'coding_identity_invalid' });
      return;
    }
    const result = readMetrics ? await runner.inspect(Object.freeze(identity),true)
      : await runner[method](Object.freeze(identity));
    if (action === 'shipping') {
      if (result?.status !== 'requested') {
        writeJson(response, 409, { error: 'coding_shipping_unconfirmed' });
        return;
      }
      const receipt = { schema_version: 'fleet-coding-shipping/v1', ...identity, status: result.status };
      const signature = createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex');
      writeJson(response, 200, { receipt, signature });
      return;
    }
    if (action === 'inspect') {
      const { status, exit_code, signal } = result ?? {};
      if (!['not_found', 'unknown', 'reserved', 'submitted', 'running', 'exited', 'rejected'].includes(status)) {
        writeJson(response, 409, { error: 'coding_inspect_unconfirmed' });
        return;
      }
      const receipt = { schema_version: 'fleet-coding-inspect/v1', ...identity, status,
        ...(status === 'exited' && readMetrics && result.metrics
          ? { metrics:result.metrics } : {}),
        ...(status === 'exited' ? { exit_code: Number.isInteger(exit_code) ? exit_code : null,
          signal: typeof signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(signal) ? signal : null } : {}) };
      const signature = createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex');
      writeJson(response, 200, { receipt, signature });
      return;
    }
    if (!['accepted', 'already_accepted'].includes(result?.status)) {
      writeJson(response, 409, { error: 'coding_start_unconfirmed' });
      return;
    }
    const receipt = { schema_version: 'fleet-coding-start/v1', ...identity, status: result.status };
    const signature = createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex');
    writeJson(response, 202, { receipt, signature });
  } catch (error) {
    const status = [400, 409, 413, 429, 503].includes(error.statusCode) ? error.statusCode : 500;
    writeJson(response, status, { error: status === 429 ? 'worker_draining' : action === 'shipping' ? 'coding_shipping_unconfirmed' : 'coding_start_unconfirmed' });
  }
}

function codingModelSelection(task, cfg) {
  const model = Object.hasOwn(task.payload, 'model') ? task.payload.model : 'gpt-6.1-terra';
  const effortByType = cfg.task_reasoning_effort ?? {};
  if (!effortByType || typeof effortByType !== 'object' || Array.isArray(effortByType)
    || Object.entries(effortByType).some(([key, value]) => !/^[a-z][a-z0-9_]{0,63}$/.test(key)
      || !['medium', 'high', 'xhigh'].includes(value))) throw Error('poteto_reasoning_configuration_invalid');
  const effort = Object.hasOwn(task.payload, 'reasoning_effort') ? task.payload.reasoning_effort
    : effortByType[task.task_type] ?? 'medium';
  if (model !== 'gpt-6.1-terra' || !['medium', 'high', 'xhigh'].includes(effort)) {
    throw Error('poteto_model_selection_invalid');
  }
  return { model, effort };
}
module.exports = { handleCodingRequest, PRIMARY_CODING_WORKER, validCodingStart, codingModelSelection };
