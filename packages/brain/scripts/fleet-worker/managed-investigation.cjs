'use strict';

const { createHash, createHmac } = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const digest = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const identity = ['protocol','action','tenant','department','role','account_ref','task_id','run_id','request_nonce','input_digest'];
const capacityReceipts = new WeakSet();
function capacityReceipt(fields) {
  const receipt = {...fields, status:'waiting_resources', execution_state:'not_started'};
  capacityReceipts.add(receipt);
  return receipt;
}
const startFields = ['prompt','model','thinking','skill_ids','timeout_ms','deadline_ms','access'];
const exact = (object, keys) => object && typeof object === 'object' && !Array.isArray(object)
  && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));

function validOperation(request) {
  const start = request?.action === 'start';
  return exact(request, start ? [...identity, ...startFields] : identity)
    && ['start','inspect','cancel'].includes(request.action) && request.protocol === 'native-agent/v1'
    && request.tenant === 'default' && request.department === 'coding-investigation'
    && request.role === 'research' && request.account_ref === 'brain-default'
    && [request.task_id, request.run_id, request.request_nonce].every(id => typeof id === 'string' && uuid.test(id))
    && typeof request.input_digest === 'string' && digest.test(request.input_digest)
    && (!start || (request.access === 'coding-investigation-read-only/v1' && Array.isArray(request.skill_ids)
      && request.skill_ids.length === 0 && request.model === 'gpt-6.2-sol' && request.thinking === 'medium'
      && typeof request.prompt === 'string' && Buffer.byteLength(request.prompt) <= 1024 * 1024));
}

function isBoundCliError(receipt, request) {
  const fields = identity.filter(key => key !== 'action');
  if (!exact(receipt, [...fields,'status','launch_state','execution_stopped','error','summary'])
    || fields.some(key => receipt[key] !== request[key])
    || typeof receipt.error !== 'string' || !/^(native_agent_|codex_auth_|activity_state_)[a-z_]+$/.test(receipt.error)
    || typeof receipt.summary !== 'string') return false;
  return (receipt.status === 'unknown' && receipt.launch_state === 'unknown' && receipt.execution_stopped === false)
    || (request.action === 'start' && receipt.status === 'rejected'
      && receipt.launch_state === 'not_started' && receipt.execution_stopped === true);
}

function readOnlyNodeOptions() {
  const flags = process.allowedNodeEnvironmentFlags;
  const permission = ['--permission','--experimental-permission'].find(flag => flags.has(flag));
  if (!permission || !flags.has('--allow-fs-read')) throw Error('native_agent_read_only_runtime_unavailable');
  return [permission,'--allow-fs-read=*'];
}

function runNativeCli(release, request, expired) {
  return new Promise((resolve, reject) => {
    // 过期的原始请求可由已签旧版 CLI 核对，Node 的只读权限禁止新建会话和启动子进程。
    const nodeOptions = expired ? readOnlyNodeOptions() : [];
    const args = [...nodeOptions,release.cli_path,release.config_path,release.bundle_sha256];
    if(release.frozen_run_id===request.run_id)args.push('--existing-run');
    const child = spawn(process.execPath, args, {
      cwd: '/', env: { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const unknown = () => reject(Error('native_agent_transport_unconfirmed'));
    const timeout = setTimeout(() => { child.kill(); unknown(); }, 15000);
    const chunks = [];
    let bytes = 0;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= 4 * 1024 * 1024) chunks.push(chunk);
      else { child.kill(); unknown(); }
    });
    child.once('error', () => { clearTimeout(timeout); unknown(); });
    child.once('close', code => {
      clearTimeout(timeout);
      try {
        if (bytes > 4 * 1024 * 1024) throw Error();
        const receipt = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (code !== 0 && (code !== 1 || !isBoundCliError(receipt, request))) throw Error();
        resolve(receipt);
      } catch { unknown(); }
    });
    child.stdin.on('error', unknown);
    child.stdin.end(JSON.stringify(request));
  });
}

function sessionEntryAbsent(release, runId) {
  // 旧版 CLI 的 existsSync 会把悬空链接和访问失败都当作不存在。
  const {state_dir} = JSON.parse(fs.readFileSync(release.config_path, 'utf8'));
  const parent = fs.lstatSync(state_dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077)) return false;
  return fs.lstatSync(path.join(state_dir, runId), {throwIfNoEntry:false}) === undefined;
}

function createManagedInvestigationRunner({admission, assertLocalResources, resolveRelease, maintenance}) {
  const activeStarts = new Set();
  async function measureCapacityFailure() {
    try { await assertLocalResources(); return null; }
    catch (error) {
      if (error.code === 'attempt_local_capacity_exhausted' && error.statusCode === 429) return error;
      throw error;
    }
  }
  async function releaseFor(sha, current, runId) {
    const release = await resolveRelease(sha, current, runId);
    if (release.bundle_sha256 !== sha) throw Error('native_agent_release_unconfirmed');
    return release;
  }
  const execute = async (sha, request) => {
    const start = request.action === 'start';
    if (!start) return runNativeCli(await releaseFor(sha, false, request.run_id), request, false);
    admission.assertCanLaunch();
    let expired = false;
    function pastDeadline() {
      // 本次已进入历史复核的请求始终使用只读 CLI，包括核验发行期间时钟回拨。
      expired ||= Number.isSafeInteger(request.deadline_ms) && request.deadline_ms <= Date.now();
      return expired;
    }
    const bound = validOperation(request) && Number.isSafeInteger(request.timeout_ms)
      && request.timeout_ms > 0 && Number.isSafeInteger(request.deadline_ms) && request.deadline_ms > request.timeout_ms
      && createHash('sha256').update(request.prompt).digest('hex') === request.input_digest;
    const limited = pastDeadline() && bound ? null : await measureCapacityFailure();
    if (limited && (!bound || request.deadline_ms - Date.now() > request.timeout_ms)) throw limited;
    let release;
    try { release = await releaseFor(sha, !pastDeadline(), request.run_id); }
    catch (error) { throw limited || error; }
    admission.assertCanLaunch();
    if (limited && !pastDeadline()) {
      // 注册仓解析器已见过冻结会话，随后目录消失也不能证明该预约从未启动。
      if (release.frozen_run_id === request.run_id) throw limited;
      // 首次请求和重送走同一入口；本次拒绝前须由原包只读核实同一身份尚无会话。
      const common = Object.fromEntries(identity.filter(key => key !== 'action').map(key => [key, request[key]]));
      const inspect = {...common, action:'inspect'};
      const prior = await runNativeCli(release, inspect, true);
      admission.assertCanLaunch();
      if (!pastDeadline()) {
        if (prior?.error !== 'native_agent_run_not_found' || !isBoundCliError(prior, inspect)
          || !sessionEntryAbsent(release, request.run_id)) throw Error('native_agent_start_unconfirmed');
        if (!pastDeadline()) return capacityReceipt(common);
      }
    }
    return runNativeCli(release, request, pastDeadline());
  };
  return {
    start: async (sha, request) => {
      if (activeStarts.has(request.run_id)) throw Error('native_agent_start_unconfirmed');
      activeStarts.add(request.run_id);
      try { return await admission.track(() => execute(sha, request)); }
      finally { activeStarts.delete(request.run_id); }
    },
    inspect: execute, cancel: execute, maintenance,
    ready: async sha => {
      admission.assertCanLaunch();
      const limited = await measureCapacityFailure();
      await releaseFor(sha, true);
      admission.assertCanLaunch();
      return limited ? capacityReceipt({bundle_sha256:sha,ready:false}) : {bundle_sha256:sha,ready:true};
    },
  };
}

async function serveManagedInvestigation(req, res, {runner, machine, token, readJson, writeJson}) {
  if (req.method !== 'POST') return writeJson(res, 405, {error:'method_not_allowed'});
  if (machine !== 'us-mac-m4' || !runner) return writeJson(res, 503, {error:'native_agent_unavailable'});
  try {
    const body = await readJson(req, 2 * 1024 * 1024);
    const preflight = exact(body?.request,['action']) && body.request.action === 'ready';
    if (!exact(body,['bundle_sha256','challenge','request']) || typeof body.bundle_sha256 !== 'string'
      || !digest.test(body.bundle_sha256) || typeof body.challenge !== 'string'
      || !uuid.test(body.challenge) || (!preflight && !validOperation(body.request))) return writeJson(res, 400, {error:'native_agent_invalid'});
    const action = body.request.action;
    const receipt = preflight ? await runner.ready(body.bundle_sha256) : await runner[action](body.bundle_sha256, body.request);
    const capacityWait = capacityReceipts.has(receipt);
    if (receipt?.status === 'waiting_resources' && !capacityWait) throw Error('native_agent_transport_unconfirmed');
    const evidence = {bundle_sha256:body.bundle_sha256,challenge:body.challenge,action,receipt};
    const signature = createHmac('sha256', token).update(JSON.stringify(evidence)).digest('hex');
    writeJson(res, capacityWait ? 429 : 200, {evidence, signature});
  } catch (error) {
    writeJson(res, error.statusCode === 429 ? 429 : 409, {error:'native_agent_transport_unconfirmed'});
  }
}

module.exports = {createManagedInvestigationRunner, serveManagedInvestigation};
