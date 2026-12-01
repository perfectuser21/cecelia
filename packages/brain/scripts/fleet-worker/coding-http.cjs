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
  const hasAuthority=input&&Object.hasOwn(input,'authority_digest');
  const fields=hasAuthority?'authority_digest,base,head,machine_id,pr,repo,request_nonce,run_id,task_id':'base,head,machine_id,pr,repo,request_nonce,run_id,task_id';
  return input && Object.keys(input).sort().join(',') === fields
    &&(!hasAuthority||typeof input.authority_digest==='string'&&/^[a-f0-9]{64}$/.test(input.authority_digest))
    && Object.hasOwn(FLEET_REPOSITORIES, input.repo) && Number.isSafeInteger(input.pr) && input.pr > 0
    && input.machine_id === PRIMARY_CODING_WORKER
    && [input.task_id, input.run_id, input.request_nonce].every(value => typeof value === 'string' && CODING_UUID.test(value))
    && [input.base, input.head].every(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha))
    && input.base !== input.head;
}

// The Fleet server authenticates the caller before this handler reads a body.
async function handleCodingRequest(request, response, { readJson, writeJson, token, machineId, runner, action, qa = false }) {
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
    if (!(qa ? validCodingQa : validCodingStart)(identity)) {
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
      const receipt = { schema_version: qa ? 'fleet-coding-qa-inspect/v1' : 'fleet-coding-inspect/v1', ...identity, status,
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
    const receipt = { schema_version: qa ? 'fleet-coding-qa-start/v1' : 'fleet-coding-start/v1', ...identity, status: result.status };
    const signature = createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex');
    writeJson(response, 202, { receipt, signature });
  } catch (error) {
    const status = [400, 409, 413, 429, 503].includes(error.statusCode) ? error.statusCode : 500;
    writeJson(response, status, { error: status === 429 ? 'worker_draining' : 'coding_start_unconfirmed' });
  }
}

module.exports = { handleCodingRequest, PRIMARY_CODING_WORKER, validCodingStart };
