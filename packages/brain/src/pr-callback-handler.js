import { requiresDirectorRead, usesShippingEvidence } from './lib/shipping-evidence.js';
import { CODING_MUTATION_TASK_TYPES } from './lib/task-type-registry.js';
import { verifyDirectorDelivery } from './lib/director-delivery.js';
import managedRepositories from '../scripts/fleet-worker/managed-coding-repositories.cjs';
/**
 * PR Callback Handler - GitHub PR 合并自动任务状态更新
 *
 * 功能：
 *   - 接收 GitHub Webhook 的 pull_request 合并事件
 *   - 根据 branch name 匹配对应任务（in_progress 优先，其次 completed）
 *   - 更新任务 pr_merged_at 和（in_progress 时）status
 *   - 触发 KR 进度重新计算（仅 in_progress 路径）
 *
 * 安全：
 *   - HMAC SHA-256 验证 Webhook secret
 *   - 幂等处理（pr_merged_at 已设置时跳过）
 */

import crypto from 'crypto';
import { updateKrProgress } from './kr-progress.js';
import { finalizeTask, afterTerminalTransition } from './lib/task-terminal.js';
import { CODING_PATHWAY_COMPLETION_SQL, codingPathwayPrMatchesSql } from './lib/coding-pathway-completion.js';
import { reconcileVerifiedMerge } from './lib/verified-merge-reconciliation.js';

const mergeRevision = /^[a-f0-9]{40}$/;
/**
 * 验证 GitHub Webhook 签名（HMAC SHA-256）。
 *
 * @param {string} secret - Webhook secret
 * @param {string} signature - X-Hub-Signature-256 header 值（格式: "sha256=<hex>"）
 * @param {Buffer|string} body - 原始请求体
 * @returns {boolean}
 */
export function verifyWebhookSignature(secret, signature, body) {
  if (!secret || !signature || !body) return false;

  if (!signature.startsWith('sha256=')) return false;

  const expectedSig = `sha256=${crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex')}`;

  // 使用 timingSafeEqual 防止时序攻击
  try {
    return crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expectedSig)
    );
  } catch {
    return false;
  }
}

/**
 * 根据分支名匹配任务（优先 in_progress，其次 completed）。
 *
 * 查询逻辑（两步）：
 *   1. 优先查 in_progress 任务（by branch 名）
 *   2. 若无，查 completed 且 pr_merged_at IS NULL 的任务
 *      （by pr_url LIKE '%branchName%' 或 metadata/payload 中的 branch 名）
 *
 * @param {import('pg').Pool} pool - PostgreSQL 连接池
 * @param {string} branchName - 分支名（如 cp-xxx 或 feature/xxx）
 * @returns {Promise<object|null>} 匹配的任务行，或 null
 */
export async function matchTaskByBranchOrUrl(pool, branchName, prUrl) {
  if (!branchName && !prUrl) return null;

  if (branchName) {
    const r = await pool.query(`
      SELECT id, title, status, project_id, goal_id, metadata, payload, task_type, result
      FROM tasks
      WHERE status = 'in_progress' AND CASE WHEN result->'ship_candidate' ? 'dod_evidence'
        THEN result#>>'{ship_candidate,task_id}' = id::text
          AND result#>>'{ship_candidate,pr_url}' = $2 AND payload->>'branch' = $1
        ELSE metadata->>'branch' = $1 OR payload->>'pr_branch' = $1 OR payload->>'expected_branch' = $1
      END
      ORDER BY (result->'ship_candidate' ? 'dod_evidence') DESC NULLS LAST, updated_at DESC LIMIT 1
    `, [branchName, prUrl ?? null]);
    if (r.rows.length > 0) return r.rows[0];
  }

  // 2. in_progress by prUrl (exact match on pr_url column or payload fields)
  if (prUrl) {
    const r = await pool.query(`
      SELECT id, title, status, project_id, goal_id, metadata, payload, task_type, result
      FROM tasks
      WHERE status = 'in_progress'
        AND (
          pr_url = $1
          OR payload->>'existing_pr_url' = $1
          OR payload->>'pr_url' = $1
        )
      ORDER BY updated_at DESC LIMIT 1
    `, [prUrl]);
    if (r.rows.length > 0) return r.rows[0];
  }

  // 3. completed / completed_no_pr by branch name（pr_merged_at IS NULL 防重复）
  if (branchName) {
    const r = await pool.query(`
      SELECT id, title, status, project_id, goal_id, metadata, payload, task_type, result
      FROM tasks
      WHERE status IN ('completed', 'completed_no_pr')
        AND pr_merged_at IS NULL
        AND (
          pr_url LIKE '%' || $1 || '%'
          OR metadata->>'branch' = $1
          OR payload->>'pr_branch' = $1
          OR payload->>'expected_branch' = $1
        )
      ORDER BY updated_at DESC LIMIT 1
    `, [branchName]);
    if (r.rows.length > 0) return r.rows[0];
  }

  // 4. completed / completed_no_pr by prUrl (exact)
  if (prUrl) {
    const r = await pool.query(`
      SELECT id, title, status, project_id, goal_id, metadata, payload, task_type, result
      FROM tasks
      WHERE status IN ('completed', 'completed_no_pr')
        AND pr_merged_at IS NULL
        AND (
          pr_url = $1
          OR payload->>'existing_pr_url' = $1
          OR payload->>'pr_url' = $1
        )
      ORDER BY updated_at DESC LIMIT 1
    `, [prUrl]);
    if (r.rows.length > 0) return r.rows[0];
  }

  console.warn(`[pr-callback] 无匹配任务: branch=${branchName} prUrl=${prUrl}（可能是手动创建的 PR）`);
  return null;
}

/**
 * 处理 GitHub PR 合并事件。
 *
 * 流程：
 *   1. 根据分支名查找 in_progress 任务
 *   2. 更新任务状态为 completed
 *   3. 记录 PR 信息到 metadata 和 payload
 *   4. 触发 KR 进度重新计算
 *
 * @param {import('pg').Pool} pool - PostgreSQL 连接池
 * @param {object} prInfo - PR 信息
 * @param {string} prInfo.repo - 仓库全名（如 owner/repo）
 * @param {number} prInfo.prNumber - PR 编号
 * @param {string} prInfo.branchName - 分支名
 * @param {string} prInfo.prUrl - PR HTML URL
 * @param {string} prInfo.mergedAt - 合并时间（ISO 字符串）
 * @param {string} prInfo.title - PR 标题
 * @returns {Promise<{
 *   matched: boolean,
 *   taskId: string|null,
 *   taskTitle: string|null,
 *   krProgressUpdated: boolean
 * }>}
 */
export async function handlePrMerged(pool, prInfo, {
  verifyDirector = verifyDirectorDelivery, reconcileMerge = reconcileVerifiedMerge,
} = {}) {
  const { repo, prNumber, branchName, prUrl, mergedAt, title: prTitle } = prInfo;
  const headSha = mergeRevision.test(prInfo.headSha ?? '') ? prInfo.headSha : null;

  console.log(`[pr-callback] PR 合并事件: repo=${repo} pr=#${prNumber} branch=${branchName}`);

  // 1. 匹配任务（in_progress 优先，其次 completed）
  const task = await matchTaskByBranchOrUrl(pool, branchName, prUrl);
  if (!task) {
    // 无任务匹配：仍写入 dev_records（task_id=null），保留 PR 历史记录
    try {
      await pool.query(
        `INSERT INTO dev_records (task_id, pr_title, pr_url, branch, merged_at)
         VALUES (NULL, $1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [prTitle, prUrl, branchName, mergedAt]
      );
      console.log(`[pr-callback] 无任务匹配，dev_records 已写入（no-task fallback）: branch=${branchName}`);
    } catch (devRecErr) {
      console.warn(`[pr-callback] dev_records no-task fallback 写入失败: ${devRecErr.message}`);
    }
    return { matched: false, taskId: null, taskTitle: null, krProgressUpdated: false };
  }

  if (managedRepositories.hasToonflowCodingScope(task.payload?.map_scope)) {
    const { TOONFLOW } = managedRepositories;
    if (!managedRepositories.matchesToonflowCodingPayload(task.payload) || repo !== TOONFLOW.repo
      || prUrl !== `https://github.com/${repo}/pull/${prNumber}` || branchName !== task.payload.branch
      || prInfo.baseBranch !== TOONFLOW.branch || prInfo.baseRepo !== repo || prInfo.headRepo !== repo || !headSha) {
      return { matched: false, taskId: null, taskTitle: null, krProgressUpdated: false };
    }
  }
  const taskId = task.id;
  const taskTitle = task.title;
  console.log(`[pr-callback] 匹配到任务: id=${taskId} title="${taskTitle}" status=${task.status}`);

  const shipping = usesShippingEvidence(task.result);
  const required = requiresDirectorRead(task);
  if (task.status !== 'completed' && (shipping || required || (repo === 'perfectuser21/cecelia'
    && (task.payload?.work_kind === 'coding_mutation' || CODING_MUTATION_TASK_TYPES.includes(task.task_type))))) {
    let reason = required ? 'DIRECTOR_DELIVERY_PENDING' : null;
    if (shipping) {
      const candidate = task.result.ship_candidate;
      if (candidate.task_id !== taskId || candidate.repo !== repo || candidate.pr_url !== prUrl || candidate.pr_number !== prNumber
        || candidate.head_sha !== headSha || !headSha || task.payload?.branch !== branchName) {
        return { matched: false, taskId: null, taskTitle: null, krProgressUpdated: false };
      }
      reason = 'SHIP_TERMINAL_PENDING';
    }
    if (!reason) {
      try {
        const delivery = await verifyDirector(task, { url: prUrl, headRefOid: headSha, mergedAt, mergeCommit: { oid: prInfo.mergeSha } });
        if (delivery) reason = 'DIRECTOR_TERMINAL_PENDING';
      } catch (error) {
        reason = error.code?.startsWith('DIRECTOR_') ? error.code : 'DIRECTOR_CHECK_UNAVAILABLE';
      }
    }
    if (reason) {
      await pool.query(`UPDATE tasks SET pr_url = COALESCE(pr_url, $2), pr_merged_at = COALESCE(pr_merged_at, $3),
        pr_status = 'merged', updated_at = NOW()
        WHERE id = $1 AND status IN ('in_progress','completed_no_pr') AND (pr_url IS NULL OR pr_url = $2)
          AND result->'ship_candidate' IS NOT DISTINCT FROM $4::jsonb`,
      [taskId, prUrl, mergedAt, task.result?.ship_candidate ?? null]);
      if (shipping && task.payload?.director_request === true) {
        try { await reconcileMerge({ pool, taskId, managedDelivery: true }); }
        catch (error) {
          reason = error?.code ?? 'VERIFIED_MERGE_MANAGED_UNAVAILABLE';
        }
      }
      return { matched: true, taskId, taskTitle, krProgressUpdated: false, completionDeferred: true, reason };
    }
  }

  // 2. 分支处理：已完成任务（含 completed_no_pr）只更新 pr_merged_at，不触发 KR 进度
  // completed_no_pr 是 PR URL 丢失导致的误判终态，GitHub MERGED 是权威真相，
  // 此处将其提升为 completed 并写入 pr_merged_at / pr_status=merged。
  if (task.status === 'completed' || task.status === 'completed_no_pr') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 终态经 lib/task-terminal.js 收口：事务内写（relay:false），COMMIT 后再接棒
      const updateResult = await finalizeTask(client, taskId, 'completed', {
        set: { pr_merged_at: mergedAt, pr_status: 'merged' },
        setIfNull: { pr_url: prUrl },
        mergePayload: { run_status: 'merged' },
        dropPayloadKeys: ['current_run_id'],
        onlyIfStatus: ['completed', 'completed_no_pr'],
        where: { sql: "pr_merged_at IS NULL AND result->'ship_candidate' IS NOT DISTINCT FROM $1::jsonb", params: [task.result?.ship_candidate ?? null] },
        relay: false,
      });

      if (updateResult.rowCount === 0) {
        // 幂等：pr_merged_at 已有值，不重复更新
        await client.query('ROLLBACK');
        console.log(`[pr-callback] 任务 ${taskId} pr_merged_at 已设置，跳过（幂等）`);
        return { matched: true, taskId, taskTitle, krProgressUpdated: false };
      }

      await client.query('COMMIT');
      console.log(`[pr-callback] 任务 ${taskId}(${task.status}) pr_merged_at 已更新（via PR #${prNumber}）`);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      console.error(`[pr-callback] pr_merged_at 更新失败: ${err.message}`);
      throw err;
    } finally {
      client.release();
    }

    // ── task_run_metrics: 回填 pr_merged = true ──
    try {
      await pool.query(`
        UPDATE task_run_metrics SET pr_merged = TRUE, updated_at = NOW()
        WHERE task_id = $1
        ORDER BY created_at DESC
        LIMIT 1
      `, [taskId]);
    } catch (metricsErr) {
      console.warn(`[pr-callback] task_run_metrics pr_merged 回填失败 (non-fatal): ${metricsErr.message}`);
    }

    // 终态钩子（lib/task-terminal.js）：completed_no_pr → completed 提升 / 已 completed 补 PR 真相后接棒
    await afterTerminalTransition(pool, taskId, 'completed');
    let krProgressUpdated = false;
    if (task.status === 'completed_no_pr') {
      try {
        let krId = task.goal_id;
        if (!krId && task.project_id) {
          const project = await pool.query('SELECT kr_id FROM projects WHERE id = $1 AND kr_id IS NOT NULL', [task.project_id]);
          krId = project.rows[0]?.kr_id;
        }
        if (krId) {
          await updateKrProgress(pool, krId);
          krProgressUpdated = true;
        }
      } catch (err) {
        console.warn(`[pr-callback] 合并后 KR 进度更新失败: ${err.message}`);
      }
    }
    return { matched: true, taskId, taskTitle, krProgressUpdated };
  }

  // 3. in_progress 任务：原有完整路径（更新 status + pr_url + pr_merged_at + KR 进度）
  const client = await pool.connect();
  let krProgressUpdated = false;

  try {
    await client.query('BEGIN');

    // 构建更新的 metadata（追加 PR 信息）
    const prMeta = {
      pr_url: prUrl,
      pr_number: prNumber,
      pr_title: prTitle,
      repo,
      merged_at: mergedAt,
      completed_via: 'github_webhook'
    };

    // 构建更新的 payload（追加 pr_url；清除活跃 run 标记：run_status → 'merged'，current_run_id → 移除）
    const payloadUpdate = {
      pr_url: prUrl,
      run_status: 'merged',
      last_run_result: {
        pr_url: prUrl,
        completed_at: mergedAt,
        status: 'AI Done',
        result_summary: `PR #${prNumber} merged: ${prTitle}`
      }
    };

    // 终态经 lib/task-terminal.js 收口：事务内写（relay:false），COMMIT 后再接棒
    const updateResult = await finalizeTask(client, taskId, 'completed', {
      set: { completed_at: mergedAt, pr_url: prUrl, pr_merged_at: mergedAt || new Date(), pr_status: 'merged' },
      mergeMetadata: prMeta,
      mergePayload: payloadUpdate,
      dropPayloadKeys: ['current_run_id'],
      onlyIfStatus: 'in_progress',
      where: { sql: "result->'ship_candidate' IS NOT DISTINCT FROM $1::jsonb", params: [task.result?.ship_candidate ?? null] },
      codingMergeProof: { prUrl, headSha },
      returning: ['goal_id', 'project_id', 'pr_url', 'pr_merged_at'],
      relay: false,
    });

    if (updateResult.rowCount === 0) {
      // PR 合并与业务验收可以先后到达。证据未齐时只保留来自 webhook 的合并事实。
      const pendingProof = await client.query(
        `UPDATE tasks SET pr_url = COALESCE(pr_url, $2), pr_merged_at = COALESCE(pr_merged_at, $3),
          pr_status = 'merged', updated_at = NOW()
        WHERE id = $1 AND status = 'in_progress' AND (pr_url IS NULL OR pr_url = $2)
          AND result->'ship_candidate' IS NOT DISTINCT FROM $5::jsonb
          AND NOT (${CODING_PATHWAY_COMPLETION_SQL} AND ${codingPathwayPrMatchesSql('$2', '$4')}) RETURNING id`,
        [taskId, prUrl, mergedAt || new Date(), headSha, task.result?.ship_candidate ?? null],
      );
      if (pendingProof.rowCount > 0) {
        await client.query('COMMIT');
        return { matched: true, taskId, taskTitle, krProgressUpdated: false, completionDeferred: true };
      }
      await client.query('ROLLBACK');
      return { matched: true, taskId, taskTitle, krProgressUpdated: false };
    }

    await client.query('COMMIT');
    console.log(`[pr-callback] 任务 ${taskId} 状态更新为 completed（via PR #${prNumber}）`);

    // ── task_run_metrics: 回填 pr_merged = true ──
    try {
      await pool.query(`
        UPDATE task_run_metrics SET pr_merged = TRUE, updated_at = NOW()
        WHERE task_id = $1
        ORDER BY created_at DESC
        LIMIT 1
      `, [taskId]);
    } catch (metricsErr) {
      console.warn(`[pr-callback] task_run_metrics pr_merged 回填失败 (non-fatal): ${metricsErr.message}`);
    }

    // 4a. 写入 dev_records（事务外，失败不影响任务更新）
    try {
      const taskDetails = await pool.query(
        'SELECT prd_content FROM tasks WHERE id = $1',
        [taskId]
      );
      const isCanary = task.payload?.canary === true || task.payload?.canary === 'true';
      await pool.query(
        `INSERT INTO dev_records (task_id, pr_title, pr_url, branch, merged_at, prd_content, is_canary)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT DO NOTHING`,
        [
          taskId,
          prTitle,
          prUrl,
          branchName,
          mergedAt,
          taskDetails.rows[0]?.prd_content || null,
          isCanary
        ]
      );
      console.log(`[pr-callback] dev_records 已写入: task_id=${taskId}`);
    } catch (devRecErr) {
      console.warn(`[pr-callback] dev_records 写入失败（非致命）: ${devRecErr.message}`);
    }

    // 4. 触发 KR 进度更新（事务外，失败不影响任务更新）
    const updatedRow = updateResult.task;
    const goalId = updatedRow.goal_id;

    if (goalId) {
      try {
        await updateKrProgress(pool, goalId);
        krProgressUpdated = true;
        console.log(`[pr-callback] KR 进度已更新: goal_id=${goalId}`);
      } catch (krErr) {
        console.error(`[pr-callback] KR 进度更新失败（非致命）: ${krErr.message}`);
      }
    } else {
      // 尝试通过 project_id 查找关联的 KR
      try {
        // 棒5（决策 ee4842a6/3feeae3e）：tasks.project_id 指向真身表 projects（棒1 PR #5731），
        // 不再需要经 okr_initiatives → okr_scopes → okr_projects 的已退役链路查找。
        const krResult = await pool.query(`
          SELECT kr_id
          FROM projects
          WHERE id = $1 AND kr_id IS NOT NULL
        `, [updatedRow.project_id]);

        if (krResult.rows.length > 0) {
          await updateKrProgress(pool, krResult.rows[0].kr_id);
          krProgressUpdated = true;
          console.log(`[pr-callback] KR 进度已更新（via project）: kr_id=${krResult.rows[0].kr_id}`);
        }
      } catch (krErr) {
        console.error(`[pr-callback] KR 进度更新失败（via project，非致命）: ${krErr.message}`);
      }
    }

  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    console.error(`[pr-callback] 任务更新失败: ${err.message}`);
    throw err;
  } finally {
    client.release();
  }

  // 终态钩子（lib/task-terminal.js）：所有事务外账目记完后接棒（完成 → handoff.next_steps 落下一棒）
  await afterTerminalTransition(pool, taskId, 'completed');
  return { matched: true, taskId, taskTitle, krProgressUpdated };
}

/**
 * 从 GitHub pull_request 事件 payload 中提取 PR 信息。
 *
 * @param {object} githubPayload - GitHub Webhook payload
 * @returns {object|null} PR 信息，或 null（非合并事件）
 */
export function extractPrInfo(githubPayload) {
  const { action, pull_request, repository } = githubPayload;

  // 只处理合并事件
  if (action !== 'closed' || !pull_request?.merged) {
    return null;
  }

  return {
    repo: repository?.full_name || '',
    prNumber: pull_request.number,
    branchName: pull_request.head?.ref || '',
    prUrl: pull_request.html_url,
    mergedAt: pull_request.merged_at,
    title: pull_request.title || '',
    ...(repository?.full_name === managedRepositories.TOONFLOW.repo ? {
      baseBranch: pull_request.base?.ref, baseRepo: pull_request.base?.repo?.full_name,
      headRepo: pull_request.head?.repo?.full_name,
    } : {}),
    ...(mergeRevision.test(pull_request.merge_commit_sha ?? '') ? { mergeSha: pull_request.merge_commit_sha } : {}),
    ...(mergeRevision.test(pull_request.head?.sha ?? '') ? { headSha: pull_request.head.sha } : {})
  };
}
