import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { directory } from '../execution-directory/directory.js';
import { assertRegisteredCodingRoute, hasRegisteredGrants } from '../execution-directory/registered-coding-repository.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function independentPeer(peer, repo) {
  if (peer.router_version !== 'work-router-v1' || peer.superseded
    || peer.receipt_id !== peer.pinned || peer.canonical_task_type !== peer.task_type) return false;
  if (peer.work_kind === 'coding_review') {
    return peer.pipeline === 'code_review' && peer.orchestrator === 'code_review'
      && ['code_review', 'research', 'qa'].includes(peer.task_type);
  }
  if (peer.work_kind === 'operations') {
    return peer.pipeline === 'operations' && peer.orchestrator === 'operations' && peer.task_type === 'data';
  }
  if (peer.work_kind !== 'coding_mutation' || !peer.repo) return false;

  // 旧的中央仓和 Workspace 在正式路由中使用 registry 短名；新仓从登记表解析物理身份。
  const canonical = peer.repo.includes('/') ? peer.repo : 'perfectuser21/' + peer.repo;
  const physical = peer.source_repo ?? (managed.codingBaseBranch(canonical) ? canonical : null);
  return managed.FULL_REPO.test(physical) && [physical, physical.split('/')[1]].includes(peer.repo)
    && (!peer.evidence_repo || peer.evidence_repo === physical) && physical !== repo;
}

export async function canDispatchRegisteredProjectTask(db, task) {
  const repo = task.payload?.base_repo;
  if (!managed.isRegisteredCodingTask(task) || !uuid.test(task.payload.routing_receipt_id)) return false;
  if (!directory.current()) await directory.refresh({pool:db});
  if (!hasRegisteredGrants(repo)) return false;
  try {
    await assertRegisteredCodingRoute(db, task, repo);
  } catch (error) {
    if (error.message === 'route_violation' || error.code === 'registered_coding_identity_mismatch') return false;
    throw error;
  }
  // 仅正式路由可以证明在途任务与当前仓独立。缺少收据或失去当前归属时沿用项目互斥。
  const {rows} = await db.query(`SELECT t.task_type, t.payload->>'routing_receipt_id' AS pinned,
      r.id::text AS receipt_id, r.canonical_task_type, r.router_version, r.work_kind, r.pipeline, r.orchestrator, r.repo,
      r.evidence->>'base_repo' AS evidence_repo, m.adapter_config->>'source_repo' AS source_repo,
      EXISTS (SELECT 1 FROM work_routing_receipts successor WHERE successor.supersedes_receipt_id = r.id) AS superseded
    FROM tasks t
    LEFT JOIN LATERAL (SELECT * FROM work_routing_receipts WHERE task_id = t.id
      ORDER BY anchor_generation DESC, created_at DESC LIMIT 1) r ON true
    LEFT JOIN map_scope_repositories m ON m.repo = r.repo
    WHERE t.project_id = $1 AND t.status = 'in_progress' AND t.id <> $2`, [task.project_id,task.id]);
  return rows.every(peer => independentPeer(peer, repo));
}
