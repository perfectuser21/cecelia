'use strict';

const { createHmac } = require('node:crypto');
const { FLEET_REPOSITORIES } = require('./workspace-manager.cjs');

const PRIMARY_CODING_WORKER = 'us-mac-m4';
const CODING_START_FIELDS = 'account_id,branch,machine_id,repo,request_nonce,run_id,task_id';
const CODING_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function validCodingStart(input) {
  return Object.keys(input).sort().join(',') === CODING_START_FIELDS
    && Object.values(input).every(value => typeof value === 'string')
    && input.machine_id === PRIMARY_CODING_WORKER
    && Object.hasOwn(FLEET_REPOSITORIES, input.repo)
    && /^cp-[A-Za-z0-9_-]{1,120}$/.test(input.branch)
    && /^team[1-6]$/.test(input.account_id)
    && [input.task_id, input.run_id, input.request_nonce].every(value => CODING_UUID.test(value));
}

function validCodingQa(input) {
  return input && Object.keys(input).sort().join(',') === 'base,head,pr,repo,task_id'
    && Object.hasOwn(FLEET_REPOSITORIES, input.repo) && Number.isSafeInteger(input.pr) && input.pr > 0
    && typeof input.task_id === 'string' && CODING_UUID.test(input.task_id)
    && [input.base, input.head].every(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha))
    && input.base !== input.head;
}

async function handleCodingQa(request, response, { readJson, writeJson, machineId, runner }) {
  if (request.method !== 'POST') return writeJson(response, 405, { error: 'method_not_allowed' });
  if (machineId !== PRIMARY_CODING_WORKER || typeof runner !== 'function') {
    return writeJson(response, 503, { error: 'coding_qa_unavailable' });
  }
  try {
    const pin = await readJson(request, 4096);
    if (!validCodingQa(pin)) return writeJson(response, 400, { error: 'coding_qa_identity_invalid' });
    const saved = await runner(Object.freeze(pin));
    if (!saved) return writeJson(response, 409, { error: 'coding_qa_unconfirmed' });
    return writeJson(response, 200, { status: 'recorded', ...pin });
  } catch (error) {
    const status = [400, 413, 429, 503].includes(error.statusCode) ? error.statusCode : 409;
    return writeJson(response, status, { error: 'coding_qa_unconfirmed' });
  }
}

// The Fleet server authenticates the caller before this handler reads a body.
async function handleCodingRequest(request, response, { readJson, writeJson, token, machineId, runner, action }) {
  if (request.method !== 'POST') {
    writeJson(response, 405, { error: 'method_not_allowed' });
    return;
  }
  if (machineId !== PRIMARY_CODING_WORKER || typeof runner?.[action] !== 'function') {
    writeJson(response, 503, { error: 'coding_runner_unavailable' });
    return;
  }
  try {
    const identity = await readJson(request, 4096);
    if (!validCodingStart(identity)) {
      writeJson(response, 400, { error: 'coding_identity_invalid' });
      return;
    }
    const result = await runner[action](Object.freeze(identity));
    if (action === 'inspect') {
      const { status, exit_code, signal } = result ?? {};
      if (!['not_found', 'unknown', 'reserved', 'submitted', 'running', 'exited', 'rejected'].includes(status)) {
        writeJson(response, 409, { error: 'coding_inspect_unconfirmed' });
        return;
      }
      const receipt = { schema_version: 'fleet-coding-inspect/v1', ...identity, status,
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
    writeJson(response, status, { error: status === 429 ? 'worker_draining' : 'coding_start_unconfirmed' });
  }
}

module.exports = { handleCodingRequest, handleCodingQa, PRIMARY_CODING_WORKER, validCodingStart };
