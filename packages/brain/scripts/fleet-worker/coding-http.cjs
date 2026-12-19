'use strict';

const { createHmac } = require('node:crypto');
const { CECELIA_REPO, authorOutcome, feedbackMatchesState } = require('./qa-author-contract.cjs');
const { codingBaseBranch, supportsProtectedShipping, TOONFLOW, WORKSPACE_REPO, resolveRegisteredWorkerBaseBranch } = require('./managed-coding-repositories.cjs');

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

function validCodingQa(input, registeredBaseBranch) {
  if (!input) return false;
  const sha = /^[a-f0-9]{40}$/;
  if (Object.hasOwn(input, 'authority_digest') && (input.repo !== CECELIA_REPO || input.phase !== undefined
    || typeof input.authority_digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.authority_digest))) return false;
  const fields = Object.keys(input).filter(key => key !== 'authority_digest').sort().join(',');
  const postMerge = fields === 'base,head,machine_id,merge_sha,merge_tree,phase,pr,repo,request_nonce,run_id,task_id'
    && input.repo === TOONFLOW.repo && input.phase === 'post-merge' && sha.test(input.merge_sha ?? '')
    && sha.test(input.merge_tree ?? '') && input.merge_sha !== input.base && input.merge_sha !== input.head;
  const authorIdentity = input.phase === 'case-author' && CODING_UUID.test(input.author_task_id ?? '')
    && CODING_UUID.test(input.failed_qa_run_id ?? '')
    && new Set([input.task_id,input.author_task_id,input.failed_qa_run_id,input.run_id,input.development_run_id]).size === 5;
  const hashed = /^[a-f0-9]{64}$/.test(input.criteria_sha256 ?? '');
  const pinned = hashed && (fields === 'base,criteria_sha256,development_run_id,head,machine_id,pr,repo,request_nonce,run_id,task_id'
    || (authorIdentity && fields === 'author_task_id,base,criteria_sha256,development_run_id,failed_qa_run_id,head,machine_id,phase,pr,repo,request_nonce,run_id,task_id'));
  const registered = Boolean(registeredBaseBranch) && !codingBaseBranch(input.repo)
    && (fields === 'base,development_run_id,head,machine_id,pr,repo,request_nonce,run_id,task_id' || pinned)
    && typeof input.development_run_id === 'string' && CODING_UUID.test(input.development_run_id)
    && input.development_run_id !== input.run_id;
  const headed = [CECELIA_REPO, WORKSPACE_REPO].includes(input.repo) && input.development_run_id === null && pinned;
  const original = Boolean(codingBaseBranch(input.repo)) && fields === 'base,head,machine_id,pr,repo,request_nonce,run_id,task_id';
  return (original || registered || headed || postMerge) && Number.isSafeInteger(input.pr) && input.pr > 0
    && input.machine_id === PRIMARY_CODING_WORKER
    && [input.task_id, input.run_id, input.request_nonce].every(value => typeof value === 'string' && CODING_UUID.test(value))
    && [input.base, input.head].every(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha))
    && input.base !== input.head;
}

function validCodingShipping(input) {
  if (!input) return false;
  const { pr, head, base, ...launch } = input;
  return supportsProtectedShipping(launch.repo) && launch.account_id === 'team6' && validCodingStart(launch)
    && [base, head].every(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha))
    && base !== head && Number.isSafeInteger(pr) && pr > 0;
}

// The Fleet server authenticates the caller before this handler reads a body.
async function registeredQaBranch(repo) {
  const { readRegisteredQaRepository } = await import('./poteto-qa-probe.mjs');
  return readRegisteredQaRepository(repo)?.base_branch;
}

async function handleCodingRequest(request, response, { readJson, writeJson, token, machineId, runner, action,
  qa = false, readQaBranch = registeredQaBranch }) {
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
    const qaBranch = qa && identity && !codingBaseBranch(identity.repo) ? await readQaBranch(identity.repo) : null;
    const valid = action === 'shipping' ? validCodingShipping(identity) : qa ? validCodingQa(identity, qaBranch) : validCodingStart(identity);
    if (!valid) {
      writeJson(response, 400, { error: 'coding_identity_invalid' });
      return;
    }
    const result = await runner[method](Object.freeze(identity));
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
      const interrupted = qa && identity.phase === 'post-merge' && status === 'exited'
        && exit_code === null && signal == null && result.error === 'coding_supervisor_lost';
      const outcome = qa && identity.phase === 'case-author' && status === 'exited'
        ? authorOutcome(exit_code,signal ?? null,result.author_protocol !== undefined) : null;
      const feedback = result?.author_feedback;
      if (feedback !== undefined && !(qa && feedbackMatchesState(identity,feedback,status,exit_code))) {
        writeJson(response,409,{error:'coding_inspect_unconfirmed'});
        return;
      }
      const receipt = { schema_version: qa ? 'fleet-coding-qa-inspect/v1' : 'fleet-coding-inspect/v1', ...identity, status,
        ...(status === 'exited' ? { exit_code: Number.isInteger(exit_code) ? exit_code : null,
          signal: typeof signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(signal) ? signal : null } : {}),
        ...(outcome && { author_outcome: outcome }),
        ...(feedback !== undefined && {author_feedback:feedback}),
        ...(interrupted && { interruption: 'supervisor_lost' }) };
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
    writeJson(response, status, { error: status === 429 ? 'worker_draining' : action === 'shipping' ? 'coding_shipping_unconfirmed' : 'coding_start_unconfirmed' });
  }
}

module.exports = { handleCodingRequest, PRIMARY_CODING_WORKER, validCodingStart };
