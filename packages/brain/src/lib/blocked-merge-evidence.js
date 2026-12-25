import { originalDirectResult, proposeDirectRecovery } from './direct-recovery.js';
import { stepSha256 } from '../../scripts/sync-steps-from-workspace.mjs';
import { isDeepStrictEqual } from 'node:util';
import { preservesShippingEvidence } from './shipping-evidence.js';
import { buildHandoff } from '../handoff.js';

function reject(code) {
  throw Object.assign(new Error(code), { code });
}

export function verifyBlockedSnapshot(task, grant) {
  const frozen = [task.id, task.description, task.payload, task.result];
  if (task.id !== grant.id || stepSha256(frozen) !== grant.snapshot) {
    reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
  }
}

export function verifyHost(candidate, grant, history) {
  const age = Date.now() - Date.parse(history?.checked_at);
  const identity = ['authority_id','epoch','owner_sha256','thread_id','supervisor_pid'];
  if (!(age >= 0 && age <= 120_000) || typeof history.checked_at !== 'string'
    || !['blocked','lease_lost'].includes(history.status)
    || !isDeepStrictEqual(history, {
      ...Object.fromEntries(identity.map(key => [key, grant[key]])),
      ...(grant.direct && { runtime: 'codex', deployment: history.deployment }),
      client_exited: true, supervisor_exited: true, stop_requested: false,
      artifacts: candidate.evidence.map(item => item.sha256), status: history.status, checked_at: history.checked_at,
    })) reject('VERIFIED_MERGE_HOST_UNVERIFIED');
}

export function prepareBlockedMerge(task, grant, history) {
  if (grant?.direct) {
    verifyBlockedSnapshot(task, grant);
    verifyHost(task.result.ship_candidate, grant, history);
    return proposeDirectRecovery(task, grant, history);
  }
  if (!grant || task.status !== 'blocked' || task.blocked_reason !== 'pr_not_merged'
    || task.blocked_detail?.message !== 'PR_MERGE_UNVERIFIED') reject('VERIFIED_MERGE_TASK_INELIGIBLE');
  verifyBlockedSnapshot(task, grant);
  const { ship_candidate: candidate } = task.result;
  verifyHost(candidate, grant, history);
  return linkReport(task, grant);
}

function linkReport(task, grant) {
  const candidate = task.result.ship_candidate;
  const { criterion } = grant;
  if (!criterion) return task;
  const direct = new Set(Object.values(candidate.dod_evidence));
  const reports = candidate.evidence.filter(item => item.verifier && !direct.has(item.sha256));
  if (reports.length !== 1) reject('VERIFIED_MERGE_EVIDENCE_INVALID');
  const { sha256, verifier, head_sha, base_sha } = reports[0];
  const linked = { ...candidate, dod_report_links: [{
    criterion, original_sha256: candidate.dod_evidence[criterion], report_sha256: sha256, verifier, head_sha, base_sha,
  }] };
  if (!preservesShippingEvidence(task.result, linked)) reject('VERIFIED_MERGE_EVIDENCE_INVALID');
  return { ...task, result: { ...task.result, ship_candidate: linked } };
}

export function blockedHandoff(task, receipt) {
  return buildHandoff({
    task_id: task.id, title: task.title, verdict: 'PASS',
    done: task.result.coding_pathway_selection.acceptance, next_steps: [],
    artifacts: { pr_urls: [receipt.pr_url], branch: task.payload.branch },
  });
}

export function verifyBlockedReplay(task, grant, history) {
  if (grant.direct) {
    const result = originalDirectResult(task, history);
    delete result.verified_merge_reconciliation;
    delete result.handoff;
    verifyBlockedSnapshot({ ...task, result }, grant);
    verifyHost(result.ship_candidate, grant, history);
    return;
  }
  const result = { ...task.result, ship_candidate: { ...task.result.ship_candidate } };
  for (const key of ['handoff','verified_merge_reconciliation','ship_terminal']) delete result[key];
  if (grant.criterion) delete result.ship_candidate.dod_report_links;
  const original = { ...task, result };
  verifyBlockedSnapshot(original, grant);
  if (!isDeepStrictEqual(linkReport(original, grant).result.ship_candidate, task.result.ship_candidate)) {
    reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
  }
  verifyHost(result.ship_candidate, grant, history);
}
