import { projectOccupantSql, exitCheckIdOrNullSql, allPeersExited } from './project-slot.js';
import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { disjointF1Paths } from '../workflow-foundation/director-f1-domains.js';
import { F1_RESOLVER } from '../workflow-foundation/director-scope.js';
import { isDeepStrictEqual } from 'node:util';
import { PROJECT_READ_ONLY_REVIEW_TYPES } from './task-type-registry.js';
import { directory, MANAGED_CODING_PROFILE, WORKSPACE_CODING_PROFILE } from '../execution-directory/directory.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from './dispatch-receipt-authority.js';
import { assertRegisteredCodingRoute, hasRegisteredGrants, registeredProfile } from '../execution-directory/registered-coding-repository.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function hasDisjointScope(left, right) {
  return Array.isArray(left) && left.length > 0 && Array.isArray(right) && right.length > 0
    && left.every(item => typeof item === 'string' && item.length > 0 && !right.includes(item))
    && right.every(item => typeof item === 'string' && item.length > 0);
}

function isRepositoryPath(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
    && !/[\\\p{Cc}]/u.test(value)
    && value.split('/').every(segment => segment && segment !== '.' && segment !== '..' && !segment.startsWith('-'));
}

async function readTrustedWriteScopes(db, repo, scopeKeys) {
  const unique = [...new Set(scopeKeys)];
  if (!unique.length || unique.some(key => typeof key !== 'string' || !key)) return null;
  const slug = repo.split('/')[1];
  const { rows } = await db.query(`SELECT node.node_key, node.attributes
    FROM map_scope_repositories mapping
    JOIN map_projection_runs projection ON projection.scope_key=mapping.scope_key AND projection.status='active'
    JOIN map_projection_nodes node ON node.run_id=projection.id AND node.node_type='capability'
    WHERE node.node_key=ANY($1::text[]) AND ((mapping.adapter_config->>'source_repo'=$2)
      OR ($2=$3 AND mapping.repo=$4 AND mapping.adapter_config->>'source_repo' IS NULL))`,
  [unique,repo,managed.WORKSPACE_REPO,slug]);
  if (rows.length !== unique.length || new Set(rows.map(row => row.node_key)).size !== unique.length) return null;
  const result = new Map();
  for (const row of rows) {
    const exact = row.attributes?.exact_paths;
    const prefixes = row.attributes?.path_prefixes;
    if (!Array.isArray(exact) || exact.length === 0 || !Array.isArray(prefixes) || prefixes.length !== 0
      || exact.some(path => !isRepositoryPath(path)) || new Set(exact).size !== exact.length) return null;
    result.set(row.node_key, new Set(exact));
  }
  return result;
}

function trustedWriteSet(scopes, trustedScopes) {
  if (!Array.isArray(scopes) || scopes.length === 0 || !trustedScopes) return null;
  const result = new Set();
  for (const scope of scopes) {
    const paths = trustedScopes.get(scope);
    if (!paths) return null;
    for (const path of paths) result.add(path);
  }
  return result;
}

function isDirectorF1(task) {
  return isDirectorCecelia(task) && task.payload.director_coding_scope.resolver === F1_RESOLVER;
}

async function independentSameRepoPeer(db, peer, task, repo, trustedScopes) {
  const payload = task.payload;
  // Fleet Worker derives both physical clone roots from the server-owned task id.
  const candidateWorkspace = uuid.test(task.id) ? `${repo}:${task.id}` : null;
  const peerWorkspace = uuid.test(peer.task_id) ? `${repo}:${peer.task_id}` : null;
  if (peer.task_type !== 'codex_dev' || peer.work_kind !== 'coding_mutation'
    || peer.pipeline !== 'agent_development' || peer.orchestrator !== 'codex-bridge'
    || peer.impact_contract_required !== false || peer.payload_work_kind !== 'coding_mutation'
    || peer.payload_change_kind !== peer.change_kind || peer.payload_repo !== peer.repo
    || peer.payload_base_repo !== repo || peer.payload_base_sha !== peer.evidence?.base_sha
    || peer.payload_branch !== peer.evidence?.branch || !isCanonicalTaskBranch(peer.payload_branch)
    || peer.payload_branch === payload.branch || !isDeepStrictEqual(peer.map_scope, peer.payload_map_scope)
    || !candidateWorkspace || !peerWorkspace || candidateWorkspace === peerWorkspace) return false;

  if (isDirectorF1(task) || peer.evidence?.director_coding_scope?.resolver === F1_RESOLVER) {
    const occupant = { id: peer.task_id, task_type: peer.task_type, status: peer.status,
      project_id: task.project_id, payload: peer.payload };
    const candidate = payload.director_coding_scope;
    const other = peer.evidence?.director_coding_scope;
    return isDirectorF1(task) && isDirectorF1(occupant) && other?.resolver === F1_RESOLVER
      && candidate.request_id !== other.request_id && disjointF1Paths(candidate, other)
      && await hasScopedManagedCodingAuthority(db, occupant);
  }

  const candidateWrites = trustedWriteSet(payload.map_scope, trustedScopes);
  const peerWrites = trustedWriteSet(peer.map_scope, trustedScopes);
  if (!hasDisjointScope(peer.map_scope, payload.map_scope) || !candidateWrites || !peerWrites
    || [...candidateWrites].some(path => peerWrites.has(path))) return false;

  if (repo === managed.WORKSPACE_REPO) {
    return peer.payload_registered_coding == null
      && peer.payload_base_ref === 'refs/heads/main'
      && (peer.evidence?.base_ref == null || peer.evidence.base_ref === peer.payload_base_ref)
      && (peer.evidence?.base_repo == null || peer.evidence.base_repo === repo);
  }
  if (repo === 'perfectuser21/cecelia') {
    const frozenWrites = peer.evidence?.director_coding_scope?.exact_paths;
    return peer.payload_registered_coding == null && peer.payload_base_ref === 'refs/heads/main'
      && peer.evidence?.base_repo === repo && peer.evidence?.base_ref === peer.payload_base_ref
      && peer.evidence?.director_coding_scope?.status === 'frozen'
      && Array.isArray(frozenWrites)
      && isDeepStrictEqual([...peerWrites].sort(), [...frozenWrites].sort());
  }
  return peer.payload_registered_coding === true && peer.evidence?.registered_coding === true
    && peer.evidence.base_repo === repo && peer.evidence.base_ref === peer.payload_base_ref
    && typeof peer.payload_base_ref === 'string' && peer.payload_base_ref.startsWith('refs/heads/')
    && managed.validBaseBranch(peer.payload_base_ref.slice(11))
    && peer.source_repo === repo;
}

async function independentPeer(db, peer, task, repo, trustedScopes) {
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
    && (physical !== repo || await independentSameRepoPeer(db, peer, task, repo, trustedScopes));
}

function hasWorkspaceGrants(repo) {
  const { grant } = directory.matches({machineId:'us-mac-m4',surface:'harness',provider:'codex',
    account:'team6',profileId:WORKSPACE_CODING_PROFILE,repo}) ?? {};
  return grant?.evidence_task_id == null && grant?.repo_scope?.length === 1 && grant.repo_scope[0] === repo;
}

function isDirectorCecelia(task) {
  const p = task.payload;
  return task.task_type === 'codex_dev' && p?.base_repo === 'perfectuser21/cecelia'
    && p.repo === 'cecelia' && p.base_ref === 'refs/heads/main' && p.registered_coding == null
    && p.work_kind === 'coding_mutation' && p.director_coding_scope?.status === 'frozen';
}

function hasDirectorCeceliaGrants(repo) {
  const { grant } = directory.matches({machineId:'us-mac-m4',surface:'harness',provider:'codex',account:'team6',
    profileId:MANAGED_CODING_PROFILE,repo}) ?? {};
  return grant?.evidence_task_id == null && grant?.repo_scope?.length === 1 && grant.repo_scope[0] === repo;
}

async function hasDirectorCeceliaRoute(db, task, blockedIdentity = null) {
  const p = task.payload;
  const route = await readDispatchRoutingReceipt(db, task, {latest:true});
  assertDispatchRoutingReceipt(task, route);
  const bound = route?.repo === p.repo && route.pipeline === 'agent_development'
    && route.orchestrator === 'codex-bridge' && route.work_kind === p.work_kind
    && route.change_kind === p.change_kind && route.impact_contract_required === false
    && route.evidence?.base_repo === p.base_repo && route.evidence?.base_ref === p.base_ref
    && route.evidence?.branch === p.branch && route.evidence?.base_sha === p.base_sha
    && isDeepStrictEqual(route.evidence?.director_coding_scope, p.director_coding_scope)
    && matchesRouteScope(route, p);
  if (!bound) return false;
  if (isDirectorF1(task)) {
    const { currentF1Scope } = await import('./director-f1-authority.js');
    if (blockedIdentity) {
      if (route.map_scope_validation_version !== 'active-business-node-v1' && route.has_v2_run !== true) return false;
      const { currentBlockedResumeF1Scope } = await import('./director-f1-authority.js');
      return Boolean(await currentBlockedResumeF1Scope(db, task, route, blockedIdentity));
    }
    return Boolean(await currentF1Scope(db, task, route));
  }
  const trustedScopes = await readTrustedWriteScopes(db, p.base_repo, p.map_scope);
  const currentWrites = trustedWriteSet(p.map_scope, trustedScopes);
  const frozenWrites = p.director_coding_scope?.exact_paths;
  return currentWrites && Array.isArray(frozenWrites)
    && isDeepStrictEqual([...currentWrites].sort(), [...frozenWrites].sort());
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
    || payload?.base_repo === managed.WORKSPACE_REPO || Boolean(registeredProfile(payload?.base_repo))
    || isDirectorCecelia(task));
}

export async function hasScopedManagedCodingAuthority(db, task) {
  const repo = task.payload?.base_repo;
  const workspace = repo === managed.WORKSPACE_REPO;
  const directorCecelia = isDirectorCecelia(task);
  if (task.task_type !== 'codex_dev' || !uuid.test(task.payload?.routing_receipt_id)
    || !isCanonicalTaskBranch(task.payload?.branch)
    || (!workspace && !directorCecelia && !managed.isRegisteredCodingTask(task))) return false;
  // 选择时重新读取当前两份授权，外层 tick 持有的旧快照不能恢复已经撤销的权限。
  const fresh = await directory.refresh({pool:db,signal:db.abortSignal});
  if (!directory.withSnapshot(fresh,() => workspace ? hasWorkspaceGrants(repo)
    : directorCecelia ? hasDirectorCeceliaGrants(repo) : hasRegisteredGrants(repo))) return false;
  try {
    if (workspace) {
      if (!await hasWorkspaceRoute(db, task)) return false;
    } else if (directorCecelia) {
      if (!await hasDirectorCeceliaRoute(db, task)) return false;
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

// Internal recovery check; the caller must hold owner locks and independently verify the exit chain.
export async function hasBlockedWorkspaceF1Authority(db, task, identity) {
  if (task.status !== 'blocked' || task.blocked_reason !== 'managed_coding_worker_exited'
    || !isDirectorCecelia(task) || !isDirectorF1(task) || !uuid.test(task.payload?.routing_receipt_id)
    || !isCanonicalTaskBranch(task.payload?.branch)) return false;
  const fresh = await directory.refresh({pool:db});
  if (!directory.withSnapshot(fresh, () => hasDirectorCeceliaGrants(task.payload.base_repo))) return false;
  try { return await hasDirectorCeceliaRoute(db, task, identity); }
  catch (error) { if (error.message === 'route_violation') return false; throw error; }
}

export async function canDispatchManagedProjectTask(db, task, lock = false) {
  if (!await hasScopedManagedCodingAuthority(db, task)) return false;
  return checkManagedProjectPeers(db, task, lock);
}

// The caller holds the project advisory lock and verifies the original run's exit chain.
export async function canDispatchBlockedWorkspaceF1(db, task, identity, lock = false) {
  if (!task.project_id || !await hasBlockedWorkspaceF1Authority(db, task, identity)) return false;
  return checkManagedProjectPeers(db, task, lock);
}

async function checkManagedProjectPeers(db, task, lock) {
  const repo = task.payload.base_repo;
  // 仅正式路由可以证明在途任务与当前仓独立。缺少收据或失去当前归属时沿用项目互斥。
  const {rows} = await db.query(`SELECT ${exitCheckIdOrNullSql('t')} AS exit_id, t.id::text AS task_id, t.task_type, t.payload->>'routing_receipt_id' AS pinned,
      t.status,t.payload,r.id::text AS receipt_id, r.canonical_task_type, r.router_version, r.work_kind, r.pipeline, r.orchestrator, r.repo,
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
    WHERE t.project_id = $1 AND ${projectOccupantSql('t')} AND t.id <> $2`, [task.project_id,task.id]);
  const sameRepoScopes = rows.flatMap(peer => {
    const canonical = peer.repo?.includes('/') ? peer.repo : `perfectuser21/${peer.repo}`;
    const physical = peer.source_repo ?? (managed.codingBaseBranch(canonical) ? canonical : null);
    return physical === repo && Array.isArray(peer.map_scope) ? peer.map_scope : [];
  });
  const trustedScopes = !isDirectorF1(task) && sameRepoScopes.length
    ? await readTrustedWriteScopes(db, repo, [...task.payload.map_scope, ...sameRepoScopes]) : null;
  const conflicts = [];
  for (const peer of rows) {
    if (!await independentPeer(db, peer, task, repo, trustedScopes)) conflicts.push(peer.exit_id);
  }
  return allPeersExited(db, conflicts, lock);
}
