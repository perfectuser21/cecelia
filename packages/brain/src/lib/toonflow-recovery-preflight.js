import { verifyGitHubCandidate } from './managed-github-candidate.js';
import { verifyToonflowRecoveryChangeScope } from './toonflow-recovery-change-scope.js';
import { hasToonflowRecoveryReservation, readToonflowRecoveryOriginal, withUnreservedToonflowRecovery } from './toonflow-recovery-lock.js';
import { verifyLockedToonflowRecoveryRoute } from './toonflow-recovery-route.js';
import { isToonflowRecoveryRequest } from './toonflow-recovery-identity.js';
import { verifyToonflowShippingRecovery } from './toonflow-shipping-recovery.js';

const blocked = code => ({ status: 'blocked', code });

export function sameToonflowRecoveryRows(original, locked) {
  return locked.task.recovery_version === original.task.recovery_version
    && locked.oldRun.recovery_version === original.oldRun.recovery_version;
}

export async function inspectToonflowRecoveryCandidate(pool, request, {
  inspectRun, verifyPull = verifyGitHubCandidate, readGitHub,
} = {}) {
  if (!isToonflowRecoveryRequest(request)) return blocked('TOONFLOW_RECOVERY_REQUEST_INVALID');
  const original = await readToonflowRecoveryOriginal(pool, request);
  if (!original) return blocked('TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED');
  const alreadyReserved = await hasToonflowRecoveryReservation(pool, request.task_id);
  if (alreadyReserved) return blocked('TOONFLOW_RECOVERY_ALREADY_RESERVED');

  const identity = await verifyToonflowShippingRecovery({ pool, request, ...original, alreadyReserved },
    { inspectRun, verifyPull, readGitHub });
  if (identity.status !== 'identity_verified') return identity;
  Object.freeze(identity.frozen_pending_criteria);
  Object.freeze(identity);
  const scope = await verifyToonflowRecoveryChangeScope(identity, { readGitHub });
  if (scope.status !== 'change_scope_verified') return scope;
  try {
    const { repo, pr, base, head, url, branch } = identity;
    if (!await verifyPull({ repo, pr, head, url }, base, branch)) return blocked('TOONFLOW_RECOVERY_GITHUB_MISMATCH');
  } catch {
    return blocked('TOONFLOW_RECOVERY_AUTHORITY_UNAVAILABLE');
  }
  return { status: 'candidate_verified', original, identity, scope };
}

// Brain-side read-only resolver for a future protected session adapter. It is
// not a route, and keeps original ownership and routing data intact.
export async function readVerifiedToonflowRecoveryQaContext(pool, request, services) {
  const candidate = await inspectToonflowRecoveryCandidate(pool, request, services);
  if (candidate.status !== 'candidate_verified') return null;
  const { original, identity, scope } = candidate;
  const context = await withUnreservedToonflowRecovery(pool, request, async locked => {
    if (!sameToonflowRecoveryRows(original, locked)) return null;
    const routeId = await verifyLockedToonflowRecoveryRoute({ ...locked, identity });
    if (!routeId) return null;
    const { id, status, result, payload } = locked.task;
    const task = { id, status, payload: {
      current_run_id: payload.current_run_id, routing_receipt_id: payload.routing_receipt_id, mode: payload.mode,
    }, result: {
      coding_pathway_selection: result.coding_pathway_selection,
      coding_pathway_prep_prd: result.coding_pathway_prep_prd,
      ship_candidate: result.ship_candidate,
    } };
    return { task, identity, scope, routeId };
  });
  return context?.routeId ? context : null;
}
