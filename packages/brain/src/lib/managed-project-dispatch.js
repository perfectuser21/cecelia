import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { isDeepStrictEqual } from 'node:util';
import { PROJECT_READ_ONLY_REVIEW_TYPES } from './task-type-registry.js';
import { directory, WORKSPACE_CODING_PROFILE } from '../execution-directory/directory.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from './dispatch-receipt-authority.js';
import { assertRegisteredCodingRoute, hasRegisteredGrants, registeredProfile } from '../execution-directory/registered-coding-repository.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function hasDisjointScope(left, right) {
  return Array.isArray(left) && left.length > 0 && Array.isArray(right) && right.length > 0
    && left.every(item => typeof item === 'string' && item.length > 0 && !right.includes(item))
    && right.every(item => typeof item === 'string' && item.length > 0);
}

function independentSameRepoPeer(peer, task, repo) {
  const payload = task.payload;
  if (peer.task_type !== 'codex_dev' || peer.work_kind !== 'coding_mutation'
    || peer.pipeline !== 'agent_development' || peer.orchestrator !== 'codex-bridge'
    || peer.impact_contract_required !== false || peer.payload_work_kind !== 'coding_mutation'
    || peer.payload_change_kind !== peer.change_kind || peer.payload_repo !== peer.repo
    || peer.payload_base_repo !== repo || peer.payload_base_sha !== peer.evidence?.base_sha
    || peer.payload_branch !== peer.evidence?.branch || !isCanonicalTaskBranch(peer.payload_branch)
    || peer.payload_branch === payload.branch || !isDeepStrictEqual(peer.map_scope, peer.payload_map_scope)
    || !hasDisjointScope(peer.map_scope, payload.map_scope)) return false;

  if (repo === managed.WORKSPACE_REPO) {
    return peer.payload_registered_coding == null
      && peer.payload_base_ref === 'refs/heads/main'
      && (peer.evidence?.base_ref == null || peer.evidence.base_ref === peer.payload_base_ref)
      && (peer.evidence?.base_repo == null || peer.evidence.base_repo === repo);
  }
  return peer.payload_registered_coding === true && peer.evidence?.registered_coding === true
    && peer.evidence.base_repo === repo && peer.evidence.base_ref === peer.payload_base_ref
    && typeof peer.payload_base_ref === 'string' && peer.payload_base_ref.startsWith('refs/heads/')
    && managed.validBaseBranch(peer.payload_base_ref.slice(11))
    && peer.source_repo === repo;
}

function independentPeer(peer, task, repo) {
  if (peer.router_version !== 'work-router-v1' || peer.superseded
    || peer.receipt_id !== peer.pinned || peer.canonical_task_type !== peer.task_type) return false;
  if (peer.work_kind === 'coding_review') {
    return peer.pipeline === 'code_review' && peer.orchestrator === 'code_review'
      && PROJECT_READ_ONLY_REVIEW_TYPES.includes(peer.task_type);
  }
  if (peer.work_kind === 'operations') {
    return peer.pipeline === 'operations' && peer.orchestrator === 'operations' && peer.task_type === 'data';
  }
  if (peer.work_kind !== 'coding_mutation' || !peer.repo) return false;

  // 旧的中央仓和 Workspace 在正式路由中使用 registry 短名；新仓从登记表解析物理身份。
  const canonical = peer.repo.includes('/') ? peer.repo : 'perfectuser21/' + peer.repo;
  const physical = peer.source_repo ?? (managed.codingBaseBranch(canonical) ? canonical : null);
  return managed.FULL_REPO.test(physical) && [physical, physical.split('/')[1]].includes(peer.repo)
    && (!peer.evidence_repo || peer.evidence_repo === physical)
    && (physical !== repo || independentSameRepoPeer(peer, task, repo));
}

function hasWorkspaceGrants(repo) {
  const { grant } = directory.matches({machineId:'us-mac-m4',surface:'harness',provider:'codex',
    account:'team6',profileId:WORKSPACE_CODING_PROFILE,repo}) ?? {};
  return grant?.evidence_task_id == null && grant?.repo_scope?.length === 1 && grant.repo_scope[0] === repo;
}

function matchesRouteScope(route, payload) {
  return Array.isArray(payload.map_scope) && payload.map_scope.length > 0 && isDeepStrictEqual(route.map_scope, payload.map_scope);
}

async function hasWorkspaceRoute(db, task) {
  const p = task.payload;
  if (p.registered_coding != null || p.repo !== 'zenithjoy-workspace' || p.work_kind !== 'coding_mutation'
    || !isCanonicalTaskBranch(p.branch) || !/^[a-f0-9]{40}$/.test(p.base_sha)
    || (p.base_ref != null && p.base_ref !== 'refs/heads/main')) return false;
  const route = await readDispatchRoutingReceipt(db, task, {latest:true});
  assertDispatchRoutingReceipt(task, route);
  const e = route?.evidence;
  return e?.branch === p.branch && e.base_sha === p.base_sha && (e.base_ref == null || e.base_ref === 'refs/heads/main')
    && (e.base_repo == null || e.base_repo === managed.WORKSPACE_REPO)
    && matchesRouteScope(route, p);
}

export function requestsScopedFleetCoding(task) {
  const payload = task.payload;
  return task.task_type === 'codex_dev' && (payload?.registered_coding === true
    || payload?.base_repo === managed.WORKSPACE_REPO || Boolean(registeredProfile(payload?.base_repo)));
}

export async function hasScopedManagedCodingAuthority(db, task) {
  const repo = task.payload?.base_repo;
  const workspace = repo === managed.WORKSPACE_REPO;
  if (task.task_type !== 'codex_dev' || !uuid.test(task.payload?.routing_receipt_id)
    || !isCanonicalTaskBranch(task.payload?.branch) || (!workspace && !managed.isRegisteredCodingTask(task))) return false;
  // 选择时重新读取当前两份授权，外层 tick 持有的旧快照不能恢复已经撤销的权限。
  const fresh = await directory.refresh({pool:db});
  if (!directory.withSnapshot(fresh,() => workspace ? hasWorkspaceGrants(repo) : hasRegisteredGrants(repo))) return false;
  try {
    if (workspace) {
      if (!await hasWorkspaceRoute(db, task)) return false;
    } else {
      const route = await assertRegisteredCodingRoute(db, task, repo);
      if (!matchesRouteScope(route, task.payload)) return false;
    }
  } catch (error) {
    if (error.message === 'route_violation' || error.code === 'registered_coding_identity_mismatch') return false;
    throw error;
  }
  return true;
}

export async function canDispatchManagedProjectTask(db, task) {
  if (!await hasScopedManagedCodingAuthority(db, task)) return false;
  const repo = task.payload.base_repo;
  // 仅正式路由可以证明在途任务与当前仓独立。缺少收据或失去当前归属时沿用项目互斥。
  const {rows} = await db.query(`SELECT t.task_type, t.payload->>'routing_receipt_id' AS pinned,
      r.id::text AS receipt_id, r.canonical_task_type, r.router_version, r.work_kind, r.pipeline, r.orchestrator, r.repo,
      r.change_kind, r.impact_contract_required, r.map_scope, r.evidence,
      t.payload->>'work_kind' AS payload_work_kind, t.payload->>'change_kind' AS payload_change_kind,
      t.payload->>'repo' AS payload_repo, t.payload->>'base_repo' AS payload_base_repo,
      t.payload->>'base_ref' AS payload_base_ref, t.payload->>'base_sha' AS payload_base_sha,
      t.payload->>'branch' AS payload_branch, t.payload->'map_scope' AS payload_map_scope,
      t.payload->'registered_coding' AS payload_registered_coding,
      r.evidence->>'base_repo' AS evidence_repo, m.adapter_config->>'source_repo' AS source_repo,
      EXISTS (SELECT 1 FROM work_routing_receipts successor WHERE successor.supersedes_receipt_id = r.id) AS superseded
    FROM tasks t
    LEFT JOIN LATERAL (SELECT * FROM work_routing_receipts WHERE task_id = t.id
      ORDER BY anchor_generation DESC, created_at DESC LIMIT 1) r ON true
    LEFT JOIN map_scope_repositories m ON m.repo = r.repo
    WHERE t.project_id = $1 AND t.status = 'in_progress' AND t.id <> $2`, [task.project_id,task.id]);
  return rows.every(peer => independentPeer(peer, task, repo));
}
