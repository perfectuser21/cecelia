/**
 * diff-gate.js — Diff Impact Gate（FR-4）
 *
 * 编码后以真实 diff 重新查询影响半径，与合同对账，进行 drift 仲裁。
 *
 * 四类情形：
 *   pass    — 实际影响 ⊆ 声明影响（完全相等或减少）
 *   extend  — 新增节点且断言已覆盖（扩展合同后放行）
 *   drift   — 新增节点缺少断言 → CONTRACT_IMPACT_DRIFT
 *   blocked — Mapper 不可判定（unavailable/stale/revision mismatch）
 *
 * fail-closed 原则：Mapper 任何不可判定情形均返回 blocked，绝不假绿。
 *
 * sprint: 08110022-relay-d96c9fa0 ws4
 */

import { canvasStorageScopeFor } from '../lib/canvas-batch-source.js';
import { CANVAS_STORAGE_NODE } from '../lib/canvas-storage-policy.js';
import { queryImpactRadius } from './map-client.js';
import { getActiveImpactContract, persistImpactContract } from './contract-store.js';
import { normalizeFreshnessEvidence } from './contract-schema.js';
import {
  createRepairTaskForGap,
  openGapForDrift,
  transitionGapStatus,
} from './gap-store.js';
import { compareImpactContract } from './diff-compare.js';
export { compareImpactContract } from './diff-compare.js';

// 瞬时 freshness 白名单（固定，来源 PRD/task 冻结）：这些码或 reason_code==null 保留 retryable=true；
// 其余具体码一律视为确定性 → fail-closed（retryable=false），宁停勿空转。
const TRANSIENT_FRESHNESS_CODES = ['fact_snapshot_stale', 'projection_revision_missing', 'projection_capabilities_empty'];

// ---------- 副作用操作 ----------

/**
 * recordDriftEvent(db, { taskId, contractId, addedNodes, addedAssertions }) — 写入 gap_events 表。
 *
 * @param {import('pg').Pool} db
 * @param {{ taskId: string, contractId?: string, addedNodes: string[], addedAssertions: string[] }} opts
 * @returns {Promise<object>}
 */
async function recordDriftGaps(db, {
  taskId,
  contractId,
  addedNodes,
  revision,
  actualNodes,
  repo,
}) {
  const gaps = [];
  const nodeById = new Map((actualNodes ?? []).map((node) => [
    node?.capability_id ?? node?.id ?? node,
    node,
  ]));
  for (const nodeId of addedNodes) {
    const node = nodeById.get(nodeId);
    const { gap } = await openGapForDrift(db, {
      sourceTaskId: taskId,
      impactNodeId: nodeId,
      owner: node?.owner ?? null,
      severity: node?.severity ?? 'medium',
      revision,
      idempotencyKey: `contract-drift:${contractId ?? 'none'}:${revision ?? 'none'}:${nodeId}`,
    });
    if (gap.owner) {
      await createRepairTaskForGap(db, gap, { repo });
      if (gap.status === 'open') {
        await transitionGapStatus(db, gap.id, 'assigned', {
          actor: gap.owner,
          idempotencyKey: `auto-assigned:${gap.id}`,
          detail: { source: 'impact_diff_gate' },
        });
      }
    }
    gaps.push(gap);
  }
  return gaps;
}

/**
 * blockTask(db, taskId) — 将任务状态更新为 blocked。
 *
 * @param {import('pg').Pool} db
 * @param {string} taskId
 * @returns {Promise<void>}
 */
async function blockTask(db, taskId) {
  await db.query(
    `UPDATE tasks
     SET status = 'blocked',
         blocked_at = COALESCE(blocked_at, NOW()),
         blocked_reason = 'contract_impact_drift',
         blocked_detail = jsonb_build_object('source', 'impact_diff_gate'),
         updated_at = NOW()
     WHERE id = $1 AND status NOT IN ('completed', 'cancelled', 'canceled', 'failed')`,
    [taskId]
  );
}

async function recordDriftAndBlockTask(db, input) {
  const isPool = typeof db.connect === 'function' && db.constructor?.name !== 'Client';
  const client = isPool ? await db.connect() : db;
  try {
    if (isPool) await client.query('BEGIN');
    const gaps = await recordDriftGaps(client, input);
    await blockTask(client, input.taskId);
    if (isPool) await client.query('COMMIT');
    return gaps;
  } catch (error) {
    if (isPool) await client.query('ROLLBACK');
    throw error;
  } finally {
    if (isPool) client.release();
  }
}

// ---------- 主函数 ----------

/**
 * evaluateDiffGate({ db, taskId, mapClient, headRevision, changedFiles }) — 运行 Diff Impact Gate。
 *
 * 步骤：
 *   1. 读取 active impact contract
 *   2. 用 mapClient 复算影响半径（head revision）
 *   3. 校验 Mapper freshness 及 revision 对齐
 *   4. compareImpactContract 对账
 *   5. 根据裁决执行副作用（drift → 写 gap_events + block 任务）
 *   6. 返回 gate verdict
 *
 * @param {{
 *   db: import('pg').Pool,
 *   taskId: string,
 *   mapClient?: Function,        // 可注入 mock（供测试使用）
 *   headRevision?: string,       // HEAD commit
 *   changedFiles?: string[],     // 本次变更文件列表
 *   repo?: string,               // 仓库标识
 * }} params
 * @returns {Promise<{
 *   gate: 'pass'|'extend'|'drift'|'blocked'|'impact_unknown',
 *   verdict?: 'pass'|'extend'|'drift',
 *   reason?: string,
 *   reason_code?: string|null,
 *   added_nodes?: string[],
 *   removed_nodes?: string[],
 *   added_assertions?: string[],
 *   contract?: object|null,
 *   gap_event?: object|null,
 *   retryable?: boolean,
 * }>}
 */
export async function evaluateDiffGate({
  db,
  taskId,
  mapClient,
  headRevision,
  changedFiles = [],
  repo,
  persistContract = persistImpactContract,
  validateRoute,
} = {}) {
  // --- 步骤 1：读取 active contract ---
  let contract = null;
  if (db) {
    try {
      contract = await getActiveImpactContract(db, taskId);
    } catch {
      // DB 不可达时 fail-closed
      return {
        gate: 'impact_unknown',
        reason: 'db_unavailable',
        retryable: true,
      };
    }
    if (!contract) {
      return {
        gate: 'impact_unknown',
        reason: 'contract_missing',
        retryable: false,
      };
    }
  }

  // --- 步骤 2：调用 Mapper 复算影响半径 ---
  if (validateRoute) {
    try {
      const canvas = await validateRoute(db, taskId, contract, repo ?? contract?.repo);
      if (canvas) {
        if (headRevision === contract.base_revision) {
          return { gate: 'impact_unknown', reason: 'canvas_diff_empty', retryable: false };
        }
        repo = contract.repo;
      }
    } catch (error) {
      return { gate: 'impact_unknown', reason: error.status ? error.code : 'db_unavailable', retryable: !error.status };
    }
  }
  const mapperFn = mapClient || queryImpactRadius;

  const scope = (contract?.contract_body?.affected_capabilities ?? []).map(item => item.capability_id);
  const usesFixedScope = scope.includes(CANVAS_STORAGE_NODE) || canvasStorageScopeFor(scope, contract?.base_revision) !== undefined;
  let mapperResult;
  try {
    mapperResult = await mapperFn({
      repo: repo || contract?.repo,
      baseRevision: contract?.base_revision,
      headRevision,
      changedFiles,
      ...(usesFixedScope ? { capabilityIds: scope } : {}),
      manifestDigest: contract?.manifest_digest,
      projectionDigest: contract?.projection_digest,
    });
  } catch {
    // Mapper 不可达 → fail-closed，返回 impact_unknown（不进入 pass/extend/drift 裁决）
    return {
      gate: 'impact_unknown',
      reason: 'mapper_unavailable',
      retryable: true,
    };
  }

  // --- 步骤 3：校验 Mapper 可判定性 ---

  // 3a. Mapper 非 fresh（freshness.status !== 'fresh' 或 freshness 缺失）→ impact_unknown
  // 透传 freshness.reason_code；确定性码 fail-closed（retryable=false），瞬时白名单/null 保留可重试。
  if (!mapperResult?.freshness || mapperResult.freshness.status !== 'fresh') {
    // 用 ?? 而非 falsy：freshness 缺失或无 reason_code 字段才落 null；空串等具体码保留为确定性。
    const reasonCode = mapperResult?.freshness?.reason_code ?? null;
    const retryable = reasonCode === null || TRANSIENT_FRESHNESS_CODES.includes(reasonCode);
    const unclaimedFiles = Array.isArray(mapperResult?.freshness?.unclaimed_files)
      ? mapperResult.freshness.unclaimed_files.slice(0, 64)
      : null;
    return {
      gate: 'impact_unknown',
      // 归因标签：具体 reason_code 存在则用之；仅 null（纯瞬时兜底）回落 mapper_stale。
      reason: reasonCode ?? 'mapper_stale',
      reason_code: reasonCode,
      retryable,
      // r43 案卷：确定性判死必须可考古——unclaimed 清单随 gate 结果落 evidence。
      ...(unclaimedFiles ? { unclaimed_files: unclaimedFiles } : {}),
    };
  }

  // 3b. revision mismatch（事实投影必须与合同 base revision 对齐）→ impact_unknown
  const expectedFactRevision = contract?.base_revision;
  if (expectedFactRevision) {
    const repoKey = repo || contract?.repo || Object.keys(mapperResult.fact_revisions ?? {})[0];
    if (!repoKey || mapperResult.fact_revisions?.[repoKey] === undefined) {
      return {
        gate: 'impact_unknown',
        reason: 'revision_evidence_missing',
        retryable: true,
      };
    }
    const mapperRevision = mapperResult.fact_revisions[repoKey];
    if (mapperRevision !== expectedFactRevision) {
      return {
        gate: 'impact_unknown',
        reason: 'revision_mismatch',
        retryable: true,
      };
    }
  }
  if (contract?.manifest_digest && mapperResult.manifest_digest !== contract.manifest_digest) {
    return { gate: 'impact_unknown', reason: 'manifest_digest_mismatch', retryable: true };
  }
  if (contract?.projection_digest && mapperResult.projection_digest !== contract.projection_digest) {
    return { gate: 'impact_unknown', reason: 'projection_digest_mismatch', retryable: true };
  }

  // --- 步骤 4：对账 ---
  const contractNodes = contract?.contract_body?.affected_capabilities ?? [];
  const contractAssertions = contract?.contract_body?.required_assertions ?? [];
  const actualNodes = mapperResult.affected_nodes ?? [];
  const actualAssertions = mapperResult.required_assertions ?? [];

  const comparison = compareImpactContract(contractNodes, actualNodes, contractAssertions, actualAssertions);

  // --- 步骤 5：执行副作用 ---
  let gapEvent = null;

  if (comparison.verdict === 'extend' && db) {
    const toCapability = (node) => (
      typeof node === 'string' ? { capability_id: node } : node
    );
    const priorBody = contract.contract_body || {};
    const extendedBody = {
      ...priorBody,
      affected_capabilities: (mapperResult.affected_nodes || []).map(toCapability),
      required_assertions: mapperResult.required_assertions || [],
      manifest_digest: mapperResult.manifest_digest,
      projection_digest: mapperResult.projection_digest,
      fact_revisions: mapperResult.fact_revisions,
      freshness_evidence: normalizeFreshnessEvidence(mapperResult.freshness),
    };
    try {
      const persisted = await persistContract(db, {
        task_id: taskId,
        change_kind: contract.change_kind,
        repo: repo || contract.repo || null,
        base_revision: contract.base_revision,
        head_revision: headRevision || null,
        manifest_digest: mapperResult.manifest_digest,
        projection_digest: mapperResult.projection_digest,
        contract_body: extendedBody,
      });
      contract = persisted.contract;
    } catch {
      return {
        gate: 'impact_unknown',
        reason: 'contract_extend_write_failed',
        retryable: true,
      };
    }
  }

  if (comparison.verdict === 'drift' && db) {
    try {
      const gaps = await recordDriftAndBlockTask(db, {
        taskId,
        contractId: contract?.id ?? null,
        addedNodes: comparison.drift_nodes?.length
          ? comparison.drift_nodes
          : comparison.added_nodes,
        actualNodes: mapperResult.affected_nodes,
        repo: repo || contract?.repo,
        revision: headRevision,
      });
      gapEvent = gaps[0] ?? null;
    } catch {
      return {
        gate: 'impact_unknown',
        reason: 'gap_ledger_write_failed',
        retryable: true,
      };
    }
  }

  // --- 步骤 6：返回裁决 ---
  const gate = comparison.verdict === 'drift' ? 'drift' : comparison.verdict;

  return {
    gate,
    verdict: comparison.verdict,
    reason_code: comparison.reason_code,
    added_nodes: comparison.added_nodes,
    removed_nodes: comparison.removed_nodes,
    added_assertions: comparison.added_assertions,
    changed_assertions: comparison.changed_assertions,
    removed_assertions: comparison.removed_assertions,
    required_assertions: contract?.contract_body?.required_assertions ?? [],
    contract: contract ?? null,
    gap_event: gapEvent,
    retryable: false,
  };
}

export default {
  compareImpactContract,
  evaluateDiffGate,
};
