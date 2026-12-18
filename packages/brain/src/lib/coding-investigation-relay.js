import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { readToonflowTargetOwners } from './toonflow-target-scope.js';
import { readInvestigationSource } from './coding-investigation-source.js';
import { continuationSourcePrefix, investigationSourcePrefix } from './coding-investigation-contract.js';
import { MAX_PATH_LENGTH, pathOwnedCapabilities } from '../map/path-ownership.js';

const { TOONFLOW, hasToonflowCodingScope } = managedRepositories;
const SHA = /^[a-f0-9]{40}$/;
const hasText = value => typeof value === 'string' && value.trim().length !== 0;

function reject() {
  throw Object.assign(new Error('coding_investigation_unverified'), { code: 'coding_investigation_unverified' });
}

// 在原 research 的持久化路由中找授权。任务 payload 和 worker 的 handoff 都不能授予执行权。
export async function codingInvestigationReceipt(pool, task, claimed = false) {
  const marked = Boolean(task.payload?.coding_investigation || claimed);
  if (task.task_type !== 'research' && !marked) return null;
  const { rows } = await pool.query(
    `SELECT parent.id AS receipt_id,parent.source_id,parent.evidence->'coding_investigation' AS coding_investigation,
            child.id AS child_id, child.title AS child_title
       FROM work_routing_receipts parent
       LEFT JOIN work_routing_receipts delivery ON delivery.source = 'child'
         AND delivery.source_id = $3 AND delivery.canonical_task_type = 'codex_dev'
         AND delivery.evidence->>'coding_investigation_task_id' = parent.task_id::text
       LEFT JOIN tasks child ON child.id = delivery.task_id AND child.parent_task_id = parent.task_id
      WHERE parent.task_id = $1 AND parent.source = 'conversation' AND parent.work_kind = 'research'
        AND parent.canonical_task_type = 'research' AND parent.source_id ~ $2`,
    [task.id, '^' + investigationSourcePrefix + '[a-f0-9]{64}$', continuationSourcePrefix + task.id],
  );
  if (!rows.length && !marked) return null;
  return rows.length === 1 ? rows[0] : {};
}

function matchesIfGiven(value, expected) {
  return value === undefined || value === expected;
}

function checkFindings(findings) {
  if (!hasText(findings?.intent) || !Array.isArray(findings.acceptance)
      || !findings.acceptance.length || !findings.acceptance.every(hasText)
      || !Array.isArray(findings.evidence) || !findings.evidence.length) reject();
  for (const item of findings.evidence) {
    if (!hasText(item?.path) || item.path.length > MAX_PATH_LENGTH || /[\\\p{Cc}]/u.test(item.path)
        || item.path.split('/').some(segment => !segment || segment === '.' || segment === '..')
        || !SHA.test(item.blob_sha ?? '')) reject();
  }
}

function toonflowEvidencePaths(origin, findings, functionalScopes) {
  if (origin.repo !== TOONFLOW.repo || origin.source_repo !== TOONFLOW.repo || origin.base_ref !== TOONFLOW.baseRef
      || origin.requested_paths_complete !== true || !Array.isArray(origin.requested_paths)
      || !Array.isArray(functionalScopes) || !functionalScopes.length || functionalScopes.includes(TOONFLOW.scope)) reject();
  const paths = new Set(findings.evidence.map(item => item.path));
  if (!origin.requested_paths.every(path => paths.has(path))) reject();
  return [...paths];
}

export async function investigationContinuation(task, record, handoff, steps, deps) {
  const readSource = deps.readInvestigationSource ?? readInvestigationSource;
  const [step] = steps;
  const { source_repo: repo, base_sha: head, base_ref: ref, change_kind: change } = record;
  if (task.task_type !== 'research' || task.status !== 'completed' || handoff.verdict !== 'PASS'
      || handoff.synthesized || handoff.brief_delta || handoff.not_done?.length
      || !matchesIfGiven(handoff.task_id, task.id) || steps.length !== 1 || step.kind !== 'dispatch_headless'
      || typeof ref !== 'string' || !/^refs\/heads\/.+$/u.test(ref) || !SHA.test(head) || !hasText(record.original_input)
      || !matchesIfGiven(step.repo_hint, repo) || !matchesIfGiven(step.base_sha, head)
      || !matchesIfGiven(step.base_ref, ref) || !matchesIfGiven(step.change_kind, change)
      || !matchesIfGiven(step.task_type, 'codex_dev') || !matchesIfGiven(step.domain, 'coding')
      || !Array.isArray(step.map_scope_hint) || !step.map_scope_hint.length || !step.map_scope_hint.every(hasText)) reject();

  const current = await readSource(repo);
  if (current?.base_ref !== ref) reject();
  const findings = step.coding_investigation;
  checkFindings(findings);
  const managed = repo === TOONFLOW.repo;
  if (managed) toonflowEvidencePaths(record, findings, step.map_scope_hint);
  const resolvePath = deps.resolveInvestigationPath
    ?? (await import('../orchestrator/remote-exact-commit-blob-resolver.js')).defaultExactCommitPathResolver;
  for (const item of findings.evidence) {
    const entry = await resolvePath({ repo, headSha: head, path: item.path });
    if (entry?.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || entry.sha !== item.blob_sha) reject();
  }
  const description = [
    record.original_input, '', '调查确认的意图', findings.intent, '', '验收条件', ...findings.acceptance,
    '', '固定源码证据', ...findings.evidence.map(item => `${repo}@${head} ${item.path} (${item.blob_sha})`),
  ].join('\n');
  return {
    source_id: continuationSourcePrefix + task.id,
    title: record.original_input.trim().slice(0, 100), description, parent_task_id: task.id,
    requested_task_type: 'codex_dev', declared_domain: 'coding', mutation_intent: 'write',
    declared_change_kind: change, repo_hint: repo, base_sha: head, map_scope_hint: managed ? [TOONFLOW.scope] : step.map_scope_hint,
  };
}

// 与开发单插入共用 writer 的事务。复用影响分析对精确路径、最长前缀和并列归属的判定。
export async function assertInvestigationMapOwnership(client, decision, contract) {
  if (decision.pipeline !== 'agent_development') reject();
  if (contract.origin.source_repo === TOONFLOW.repo) {
    if (decision.repo !== TOONFLOW.registry || !hasToonflowCodingScope(decision.map_scope)) reject();
    const paths = toonflowEvidencePaths(contract.origin, contract.findings, contract.functionalScopes);
    const snapshot = await readToonflowTargetOwners(client, paths, true);
    if (!snapshot) reject();
    const owners = new Set(snapshot.owners.map(item => item.nodeKey));
    const scopes = new Set(contract.functionalScopes);
    if (owners.size !== scopes.size || [...scopes].some(key => !owners.has(key))) reject();
    return snapshot;
  }
  if (decision.repo !== contract.origin.repo) reject();
  const { rows } = await client.query(
    `SELECT node.node_key, node.attributes FROM map_scope_repositories mapping
       JOIN map_projection_runs projection ON projection.scope_key = mapping.scope_key AND projection.status = 'active'
       JOIN map_manifest_versions manifest ON manifest.id = projection.manifest_version_id
         AND manifest.scope_key = mapping.scope_key AND manifest.status = 'active'
       JOIN map_projection_nodes node ON node.run_id = projection.id AND node.node_type = 'capability'
      WHERE mapping.repo = $1 FOR SHARE OF mapping, projection, manifest, node`, [decision.repo],
  );
  const owners = new Set();
  for (const { path } of contract.findings.evidence) {
    const matches = pathOwnedCapabilities(path, rows);
    if (matches.length !== 1) reject();
    owners.add(matches[0].node_key);
  }
  if (owners.size !== decision.map_scope.length || decision.map_scope.some(scope => !owners.has(scope))) reject();
}
