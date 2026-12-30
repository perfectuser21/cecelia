import { isDeepStrictEqual } from 'node:util';
import { requiresDirectorRead, shippingTerminalMatches } from './shipping-evidence.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { directorChanged, directorDependencies } from './director-inputs.js';
import { buildHandoff } from '../handoff.js';
import { readNativeDelivery } from './coding-pathway-completion.js';
import { nativeCompletionError } from './poteto-playbooks.js';

const run = promisify(execFile);
const sha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const automationGrants = z.array(z.strictObject({
  project_id: z.string().regex(uuid), task_id: z.string().regex(uuid),
  pr_number: z.int().positive(), head_sha: z.string().regex(sha),
}));

function automationAllowed(task, candidate) {
  const config = process.env.DIRECTOR_AUTOMATION_GRANTS;
  if (!config || requiresDirectorRead(task)) return false;
  try {
    const grants = automationGrants.parse(JSON.parse(config));
    return grants.some(grant => grant.project_id === task.project_id && grant.task_id === task.id
      && grant.pr_number === candidate.pr_number && grant.head_sha === candidate.head_sha);
  } catch {
    return false;
  }
}

function refuse(code) {
  throw Object.assign(new Error(code), { code });
}

export async function directorMerge(task, readPr) {
  const candidate = task.result?.ship_candidate;
  if (!candidate || candidate.repo !== 'perfectuser21/cecelia' || candidate.task_id !== task.id
    || !Number.isSafeInteger(candidate.pr_number) || candidate.pr_number < 1 || !sha.test(candidate.head_sha)
    || candidate.pr_url !== 'https://github.com/perfectuser21/cecelia/pull/' + candidate.pr_number) return null;
  const pr = await readPr(candidate.pr_url, 3500);
  if (pr.url !== candidate.pr_url || pr.headRefOid !== candidate.head_sha || pr.state !== 'MERGED'
    || pr.baseRefName !== 'main' || pr.isCrossRepository !== false || !sha.test(pr.mergeCommit?.oid)) return null;
  return { head_sha: candidate.head_sha, pr_number: candidate.pr_number, merge_sha: pr.mergeCommit.oid,
    ...(automationAllowed(task, candidate) && { automation_allowed: true }) };
}

async function lockedDependencies(ref) {
  const { stdout } = await run('gh', ['api', 'repos/perfectuser21/cecelia/contents/package-lock.json?ref=' + ref,
    '-H', 'Accept: application/vnd.github.raw+json'], { timeout: 10000, maxBuffer: 32 * 1024 * 1024 });
  return directorDependencies(JSON.parse(stdout).packages);
}

async function changed(merge) {
  const cwd = process.env.REPO_ROOT;
  if (!cwd || !sha.test(merge)) refuse('DIRECTOR_SCOPE_UNKNOWN');
  let parent;
  try {
    const { stdout } = await run('git', ['--no-replace-objects', 'rev-parse', '--verify', merge + '^1'], { cwd });
    parent = stdout.trim();
  } catch {
    const { stdout } = await run('gh', ['api', 'repos/perfectuser21/cecelia/commits/' + merge + '?per_page=100',
      '--jq', '{sha, parents: [.parents[].sha], files: [.files[] | .filename, .previous_filename // empty]}'], { timeout: 10000 });
    const { sha: actual, parents, files } = JSON.parse(stdout);
    if (actual !== merge || !Array.isArray(files) || !files.length || files.length >= 100 || files.some(path =>
      path.startsWith('packages/mcp-readonly/') || ['scripts/deploy/director-host.sh','package.json'].includes(path))) {
      refuse('DIRECTOR_SCOPE_UNKNOWN');
    }
    if (!files.includes('package-lock.json')) return false;
    // 根清单未变，使用与本地相同的依赖解析，限定为单父提交。
    if (!Array.isArray(parents) || parents.length !== 1 || !sha.test(parents[0]) || parents[0] === merge) {
      refuse('DIRECTOR_SCOPE_UNKNOWN');
    }
    const [before, after] = await Promise.all([lockedDependencies(parents[0]), lockedDependencies(merge)]);
    return !isDeepStrictEqual(before, after);
  }
  return directorChanged(parent, merge, cwd);
}

export async function readCurrent(taskId) {
  if (taskId !== undefined && !uuid.test(taskId)) refuse('DIRECTOR_REQUEST_MISMATCH');
  const journal = taskId === undefined ? '' : `journalctl --no-pager --quiet -o cat -n 20 -u "$unit" "_SYSTEMD_INVOCATION_ID=$invocation" "_PID=$pid" --grep='^director[.]delivery .*"task_id":"${taskId}"' || test "$?" = 1`;
  const command = `set -eu
unit=cecelia-director.service
systemctl is-active --quiet "$unit"
pid=$(systemctl show -p MainPID --value "$unit")
invocation=$(systemctl show -p InvocationID --value "$unit")
test -n "$invocation"
root=$(readlink -f /opt/cecelia-director/current)
test "$(readlink -f /proc/$pid/cwd)" = "$root/packages/mcp-readonly"
ss -H -lntp 'sport = :8788' | grep -Eq "127[.]0[.]0[.]1:8788 .*pid=$pid,"
printf '%s\\n' "$root" "$invocation"
${journal}
test "$invocation" = "$(systemctl show -p InvocationID --value "$unit")"
test "$root" = "$(readlink -f /opt/cecelia-director/current)"`;
  const { stdout } = await run('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    'root@172.17.0.1', command,
  ], { timeout: 10000, maxBuffer: 65536 });
  const [root, invocation, ...lines] = stdout.trim().split('\n');
  return {
    invocation,
    version: /^\/mnt\/openclaw_data\/cecelia-director\/([a-f0-9]{40})$/.exec(root)?.[1],
    events: lines.filter(line => line.startsWith('director.delivery '))
      .map(line => JSON.parse(line.slice('director.delivery '.length))),
  };
}

// 原生有头单只在本次校验中投影 PR 身份，不写回旧交付字段。
export function projectlessCandidate(task) {
  if (task.result?.ship_candidate) return task.result.ship_candidate;
  if (task.project_id !== null || task.status !== 'in_progress' || task.payload?.repo !== 'cecelia'
    || task.payload.orchestrator !== 'headed-session' || task.payload.delivery_scope === 'pr_only'
    || task.result?.coding_pathway_selection?.actor !== task.claimed_by) return null;
  const delivery = readNativeDelivery(task);
  if (!delivery || nativeCompletionError(task.result, delivery)) return null;
  return { ...delivery, task_id:task.id, branch:task.payload.branch, pr_number:Number(delivery.pr_url.split('/').at(-1)) };
}

function projectlessHeaded(task) {
  const p = task.payload, candidate = projectlessCandidate(task);
  return task.project_id == null && task.status === 'in_progress' && task.task_type === 'dev'
    && task.executor_kind === 'headed-session' && !requiresDirectorRead(task)
    && p?.headed_manual === 'true' && p.orchestrator === 'headed-session'
    && p.work_kind === 'coding_mutation' && p.repo === 'cecelia' && typeof task.claimed_by === 'string'
    && task.claimed_by.length > 0 && task.result?.coding_pathway_selection?.actor === task.claimed_by
    && candidate?.actor === task.claimed_by && candidate.task_id === task.id;
}

export async function verifyDirectorDelivery(task, pr, { changes = changed, observe = readCurrent, machine, standalone, requireMachineRead = false } = {}) {
  const merge = pr.mergeCommit?.oid;
  const touched = await changes(merge).catch(() => refuse('DIRECTOR_SCOPE_UNKNOWN'));
  if (!touched && !requiresDirectorRead(task)) return null;
  const candidate = task.result?.ship_candidate;
  if (standalone && projectlessHeaded(task)) return standalone();
  if (!uuid.test(task.id) || !uuid.test(task.project_id) || candidate?.task_id !== task.id
    || candidate.repo !== 'perfectuser21/cecelia' || candidate.head_sha !== pr.headRefOid
    || candidate.pr_url !== pr.url || !sha.test(merge) || !sha.test(pr.headRefOid)) refuse('DIRECTOR_REQUEST_MISMATCH');
  const { version, invocation, events } = await observe(task.id).catch(() => refuse('DIRECTOR_READBACK_UNAVAILABLE'));
  if (!sha.test(version) || (touched && version !== merge)) refuse('DIRECTOR_VERSION_MISMATCH');
  const allowAutomation = automationAllowed(task, candidate);
  // 一次性复核必须在本事务内消费，已有普通读取仍留作历史事实。
  const event = !requireMachineRead && events.findLast(row => row.task_id === task.id && row.project_id === task.project_id
    && (row.mode === undefined || (row.mode === 'authorized_automation' && allowAutomation))
    && row.merge_sha === merge && row.director_sha === version
    && row.head_sha === candidate.head_sha && row.pr_number === candidate.pr_number && uuid.test(row.receipt_id)
    && Date.parse(row.delivered_at) >= Date.parse(pr.mergedAt) && Date.parse(row.delivered_at) <= Date.now());
  if (!event && machine && task.payload?.director_request === true && task.payload.director_read_policy == null) {
    return machine({ version, invocation });
  }
  if (!event) refuse('DIRECTOR_RESULT_READ_REQUIRED');
  return { director_delivery: {
    task_id: task.id, project_id: task.project_id, head_sha: candidate.head_sha, merge_sha: merge,
    ...(event.mode && { mode: event.mode }),
    director_sha: version, receipt_id: event.receipt_id, delivered_at: event.delivered_at, channel: 'project_task',
  } };
}

export async function directorCompletion(task, pr, patch, verifyDirector = verifyDirectorDelivery, options = {}) {
  const required = requiresDirectorRead(task);
  if (!required && !pr.url.startsWith('https://github.com/perfectuser21/cecelia/pull/')) return null;
  let completion;
  const checked = () => completion ??= prepareCompletion(task, pr, patch, options);
  const machine = options.db && (async runtime => {
    const { machineAuthority } = await import('./director-machine-authority.js');
    const grant = await machineAuthority(options.db, task);
    if (!grant) refuse('DIRECTOR_RESULT_READ_REQUIRED');
    if (pr.state !== 'MERGED' || pr.baseRefName !== 'main' || pr.isCrossRepository !== false
      || pr.headRefName !== task.payload.branch || !(Date.parse(pr.mergedAt) <= Date.now())) {
      refuse('DIRECTOR_REQUEST_MISMATCH');
    }
    const evidence = checked();
    const { readMachineResult } = await import('./director-machine-read.js');
    const delivery = await readMachineResult(task, pr, { ...runtime, completion: evidence })
      .catch(() => refuse('DIRECTOR_MACHINE_READ_FAILED'));
    if (!isDeepStrictEqual(grant, await machineAuthority(options.db, task))) refuse('DIRECTOR_MACHINE_REVOKED');
    const director_delivery = { ...delivery, decision_id: grant.decision_id, request_hash: grant.request_hash };
    await options.db.query(`INSERT INTO task_events(task_id,event_type,payload)
      VALUES ($1,'director_machine_consumed',$2::jsonb)`, [task.id, director_delivery]);
    return { director_delivery };
  });
  const standalone = options.db && projectlessHeaded(task) && (async () => {
    const { assertHeadedQaRoute, readDispatchRoutingReceipt } = await import('./dispatch-receipt-authority.js');
    const route = await assertHeadedQaRoute(options.db, task);
    const locked = await readDispatchRoutingReceipt(options.db, task, { latest: true, lock: true });
    if (!isDeepStrictEqual(route, locked)) refuse('DIRECTOR_RUNTIME_UNVERIFIED');
    const candidate = projectlessCandidate(task);
    if (pr.state !== 'MERGED' || pr.baseRefName !== 'main' || pr.isCrossRepository !== false
      || pr.headRefName !== task.payload.branch || candidate.branch !== task.payload.branch
      || route.id !== task.payload.routing_receipt_id) refuse('DIRECTOR_REQUEST_MISMATCH');
    const evidence = task.result.ship_candidate ? checked() : {};
    const { verifyProjectlessDirectorRuntime } = await import('./director-runtime-proof.js');
    const director_runtime = await verifyProjectlessDirectorRuntime(task, pr);
    const after = await assertHeadedQaRoute(options.db, task);
    if (!isDeepStrictEqual(route, after)) refuse('DIRECTOR_RUNTIME_UNVERIFIED');
    return { director_runtime, ...evidence };
  });
  const receipt = machine || standalone ? await verifyDirector(task, pr, { machine, standalone, requireMachineRead: options.requireMachineRead }) : await verifyDirector(task, pr);
  if (!receipt && !required) return null;
  if (receipt?.director_runtime && standalone) return receipt;
  if (!receipt?.director_delivery) refuse('DIRECTOR_DELIVERY_MISSING');
  return { director_delivery: receipt.director_delivery, ...checked() };
}

function prepareCompletion(task, pr, patch, options) {
  if (options.recoverManagedHandoff && !patch?.handoff && !task.result?.handoff) {
    const acceptance = task.result?.coding_pathway_selection?.acceptance;
    const evidence = task.result?.ship_candidate?.dod_evidence;
    if (!Array.isArray(acceptance) || acceptance.length === 0
      || acceptance.some(item => typeof item !== 'string' || !item.trim() || typeof evidence?.[item] !== 'string')) {
      refuse('DIRECTOR_HANDOFF_EVIDENCE_MISSING');
    }
    patch = { ...patch, handoff: buildHandoff({
      task_id: task.id,
      title: task.result.coding_pathway_selection.intent || task.title || '',
      verdict: 'PASS',
      done: acceptance,
      next_steps: [{ kind: 'note', title: '完成，无下一步' }],
      artifacts: { pr_urls: [pr.url], branch: task.payload?.branch ?? null,
        docs: task.result.ship_candidate.evidence?.map(item => item?.path).filter(Boolean) },
    }) };
  }
  return checkDirectorHandoff(task, pr, patch);
}

export function checkDirectorHandoff(task, pr, patch) {
  const ship_terminal = patch?.ship_terminal ?? task.result?.ship_terminal;
  const handoff = patch?.handoff ?? task.result?.handoff;
  if (!shippingTerminalMatches(task.result, ship_terminal) || ship_terminal.merge_sha !== pr.mergeCommit?.oid
    || ship_terminal.head_sha !== pr.headRefOid || ship_terminal.task_id !== task.id || ship_terminal.pr_url !== pr.url) {
    refuse('DIRECTOR_TERMINAL_MISSING');
  }
  if (handoff?.schema_version !== 1 || handoff.task_id !== task.id || handoff.verdict !== 'PASS'
    || !Array.isArray(handoff.artifacts?.pr_urls) || !handoff.artifacts.pr_urls.includes(pr.url)) {
    refuse('DIRECTOR_HANDOFF_MISSING');
  }
  return { ship_terminal, handoff };
}
