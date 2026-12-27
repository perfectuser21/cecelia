import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import {assertRouteSnapshotLaunchAuthority} from '../orchestrator/route-snapshot-authority.js';
import {isRetiredDevelopmentTask} from './task-type-registry.js';

export async function readDispatchRoutingReceipt(db, task, { latest = false, lock = false } = {}) {
  const receiptId = task.payload?.routing_receipt_id;
  if (!receiptId) return null;
  const { rows: [receipt] } = await db.query(
    `SELECT receipt.*,
            EXISTS (
              SELECT 1 FROM work_routing_receipts successor
               WHERE successor.supersedes_receipt_id = receipt.id
            ) AS superseded,
            EXISTS (
              SELECT 1 FROM initiative_runs run
               WHERE run.current_task_id = receipt.task_id
                 AND run.orchestrator_version = 'v2'
            ) AS has_v2_run
       FROM work_routing_receipts receipt
      WHERE receipt.id = $1 AND receipt.task_id = $2
        ${latest ? `AND receipt.id = (
          SELECT id FROM work_routing_receipts WHERE task_id = $2
           ORDER BY anchor_generation DESC, created_at DESC LIMIT 1
        )` : ''}${lock ? ' FOR UPDATE OF receipt NOWAIT' : ''}`,
    [receiptId, task.id],
  );
  return receipt ?? null;
}

export async function readLatestDispatchRoutingReceipt(db, task, { lock = false } = {}) {
  const { rows: [receipt] } = await db.query(
    `SELECT receipt.*,
            EXISTS (SELECT 1 FROM work_routing_receipts successor
              WHERE successor.supersedes_receipt_id = receipt.id) AS superseded
       FROM work_routing_receipts receipt WHERE receipt.task_id=$1
       ORDER BY receipt.anchor_generation DESC, receipt.created_at DESC LIMIT 1
       ${lock ? 'FOR UPDATE OF receipt NOWAIT' : ''}`, [task.id]);
  return receipt ?? null;
}

const CECELIA_REPO = 'perfectuser21/cecelia';
const HEADED_REPOS = Object.freeze({ cecelia: CECELIA_REPO, 'zenithjoy-workspace': 'perfectuser21/zenithjoy-workspace' });
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;

export function headedRepo(task) {
  const repo = task?.payload?.repo;
  return typeof repo === 'string' && Object.hasOwn(HEADED_REPOS, repo) ? HEADED_REPOS[repo] : null;
}

function isHeadedCodingTask(task) {
  const payload = task?.payload;
  return task?.task_type === 'dev' && task.executor_kind === 'headed-session'
    && headedRepo(task) !== null && payload.work_kind === 'coding_mutation'
    && payload.headed_manual === 'true' && (payload.mode == null || payload.mode === 'headed')
    && payload.current_run_id == null && UUID.test(payload.routing_receipt_id ?? '')
    && SHA.test(payload.base_sha ?? '') && /^cp-[a-z0-9][a-z0-9_-]{0,119}$/.test(payload.branch ?? '');
}

export async function assertHeadedQaRoute(db, task) {
  if (!isHeadedCodingTask(task)) throw Error('headed_qa_route_mismatch');
  const receipt = await readDispatchRoutingReceipt(db, task, { latest: true });
  assertDispatchRoutingReceipt(task, receipt, { hasV2Run: receipt?.has_v2_run === true });
  if (receipt.evidence?.base_sha !== task.payload.base_sha || receipt.evidence?.branch !== task.payload.branch) {
    throw Error('headed_qa_route_mismatch');
  }
  return receipt;
}

export function assertDispatchRoutingReceipt(task, receipt, {hasV2Run=false}={}) {
  if(isRetiredDevelopmentTask(task))throw Error('route_violation');
  const coding=task?.task_type==='dev'||task?.payload?.work_kind==='coding_mutation';
  if(!coding)return true;
  const headed=task.task_type==='dev';
  if(!receipt || receipt.id!==task.payload?.routing_receipt_id || receipt.task_id!==task.id
    || receipt.superseded===true || receipt.router_version!=='work-router-v1'
    || receipt.work_kind!=='coding_mutation'
    || receipt.canonical_task_type!==task.task_type
    || receipt.pipeline!==(headed?'headed_development':'agent_development')
    || receipt.orchestrator!==(headed?'headed-session':'codex-bridge')
    || receipt.change_kind!==task.payload?.change_kind || receipt.repo!==task.payload?.repo
    || receipt.impact_contract_required!==headed)throw Error('route_violation');
  if (receipt.evidence?.director_model_selection || Object.hasOwn(task.payload ?? {}, 'director_request_options')) {
    const selection = receipt.evidence?.director_model_selection;
    if (!selection || selection.model !== task.payload.model || selection.reasoning_effort !== task.payload.reasoning_effort
      || selection.coding_task_type !== task.payload.coding_task_type) throw Error('route_violation');
  }
  const { TOONFLOW, matchesToonflowCodingPayload } = managedRepositories;
  if (receipt.repo === TOONFLOW.registry && !headed
    && (!matchesToonflowCodingPayload(task.payload) || receipt.evidence?.base_sha !== task.payload.base_sha
      || receipt.evidence?.base_ref !== task.payload.base_ref || receipt.evidence?.branch !== task.payload.branch
      || !managedRepositories.hasToonflowCodingScope(receipt.map_scope))) throw Error('route_violation');
  try{assertRouteSnapshotLaunchAuthority({taskStatus:task.status,validationVersion:receipt.map_scope_validation_version,hasV2Run});}
  catch{throw Error('route_violation');}
  return true;
}
