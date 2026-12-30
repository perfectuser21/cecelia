import { usesShippingEvidence } from '../lib/shipping-evidence.js';
import { assertAudioPlanStatusChange, isAudioPlanFailure } from '../lib/audio-source-plan-authority.js';
import { assertCanvasClaim } from '../lib/canvas-batch-source.js';
import {verifyTaskCompletionPr} from '../lib/task-completion-pr.js';
import { nativeCompletionPatch } from '../lib/relay-baton.js';
import { ordinaryHeadedTask } from '../lib/poteto-playbooks.js';
import {managedCiRecoveryMutationError,codingPathwayCompletionError,codingPathwayMutationError} from '../lib/coding-pathway-completion.js';
import {headedTaskMutation} from './task-headed-takeover.js';
import { rateLimit } from 'express-rate-limit';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';
import { afterTerminalTransition, isRelayTerminalStatus, isTerminalStatus } from '../lib/task-terminal.js';
import { authoringMutationError } from '../workflow-authoring/task-guard.js';
import { requestDispatchWake } from '../lib/dispatch-wake.js';

/** 注册 tasks/:id 的字段更新与状态保护路由。 */
export function registerTaskPatchRoute(router, { pool, terminalStatuses }) {
  router.patch('/:id', rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS), headedTaskMutation(pool,async (req, res, pool) => {
    try {
      const {
        status,
        priority,
        title,
        okr_initiative_id: okrInitiativeId,
        pr_url: prUrl,
        result: taskResult,
        description,
      } = req.body;
      const reservedError = authoringMutationError(null, { result: taskResult }) ?? managedCiRecoveryMutationError(taskResult);
      if (reservedError) return res.status(409).json(reservedError);

      const setClauses = [];
      let stageResult;
      if (status !== undefined) {
        const current = await pool.query(
          `SELECT id, status, claimed_by, executor_kind, payload, result,
                  task_type, title, description, project_id, area_id, summary,
                  payload->>'review_required' AS review_required_raw, review_status, pr_url, pr_merged_at,
                  EXISTS (
                    SELECT 1 FROM harness_gaps
                    WHERE source_task_id = tasks.id AND status <> 'resolved'
                  ) AS has_unresolved_harness_gaps,
                  EXISTS (
                    SELECT 1 FROM harness_gap_dependencies
                    WHERE source_task_id = tasks.id AND status = 'pending'
                  ) OR EXISTS (
                    SELECT 1 FROM task_dependencies
                    WHERE from_task_id = tasks.id
                      AND edge_type = 'hard'
                      AND status = 'pending'
                  ) AS has_pending_hard_dependencies
           FROM tasks
           WHERE id = $1`,
          [req.params.id],
        );
        if (!current.rows.length) {
          return res.status(404).json({ error: 'Task not found', id: req.params.id });
        }
        const currentTask = current.rows[0];
        assertAudioPlanStatusChange(currentTask, status);
        const authoringError = authoringMutationError(currentTask, { status });
        if (authoringError) return res.status(409).json(authoringError);
        if (status === 'in_progress' && currentTask.status === 'blocked'
          && (currentTask.payload?.headed_manual === true || currentTask.payload?.headed_manual === 'true')
          && !currentTask.claimed_by) {
          return res.status(409).json({
            code: 'CLAIM_REQUIRED_FOR_BLOCKED_RECOVERY',
            error: '有头任务恢复前须先 POST /tasks/:id/claim，由真实执行者认领',
          });
        }
        if (
          currentTask.status === 'blocked'
          && ['queued', 'in_progress', 'completed'].includes(status)
          && (
            currentTask.has_unresolved_harness_gaps || currentTask.has_pending_hard_dependencies
          )
        ) {
          return res.status(409).json({
            error: 'harness_gap_dependencies_unresolved',
            details: '硬依赖尚未验真完成',
          });
        }
        if (terminalStatuses.includes(currentTask.status) && !terminalStatuses.includes(status)) {
          return res.status(409).json({
            error: 'State machine violation',
            details: `Cannot transition from terminal status '${currentTask.status}' to '${status}'`,
          });
        }
        if (status === 'in_progress') {
          await assertCanvasClaim(pool, { ...currentTask, id: req.params.id }, currentTask.executor_kind ?? 'headed-session', { lock: true });
        }
        if (status === 'completed' && taskResult !== undefined && ordinaryHeadedTask(currentTask)) {
          const error = codingPathwayMutationError(currentTask, taskResult, status);
          if (error) return res.status(422).json(error);
        }
        if (status === 'completed' && currentTask.status !== 'completed') {
          if (currentTask.review_required_raw === 'true' && currentTask.review_status !== 'approved') {
            return res.status(422).json({code:'REVIEW_NOT_APPROVED',error:'完成前必须通过审核'});
          }
          stageResult = (await verifyTaskCompletionPr(currentTask, req.body, {workspace:{db:pool}}))?.stageResult;
          if (stageResult?.director_delivery?.mode === 'machine_consumer' &&
              ((title !== undefined && title !== currentTask.title) ||
               (description !== undefined && description !== currentTask.description))) {
            return res.status(422).json({ code: 'DIRECTOR_REQUEST_MISMATCH' });
          }
        }
        if (isRelayTerminalStatus(status) && currentTask.status !== status
          && (status !== 'completed' || !usesShippingEvidence(currentTask.result))) {
          const codingError = codingPathwayCompletionError(currentTask, status, {terminal:req.body.result?.ship_terminal});
          if (codingError) return res.status(422).json(codingError);
        }
        if (status === 'completed' && currentTask.status !== status && ordinaryHeadedTask(currentTask)) {
          setClauses.push('claimed_by = NULL', 'claimed_at = NULL');
          stageResult = await nativeCompletionPatch(pool, { ...currentTask, title: title ?? currentTask.title },
            stageResult, req.headers['x-session-id']);
        }
      }

      const params = [];
      let paramIndex = 1;
      if (status !== undefined) {
        setClauses.push(`status = $${paramIndex++}`);
        params.push(status);
        if (status === 'in_progress') {
          setClauses.push('started_at = COALESCE(started_at, NOW())');
          setClauses.push(`claimed_by = COALESCE(claimed_by, $${paramIndex++})`);
          params.push(`session:${req.headers?.['x-session-id'] || 'engine-patch'}`);
          setClauses.push('claimed_at = COALESCE(claimed_at, NOW())');
          setClauses.push(`executor_kind = COALESCE(executor_kind, $${paramIndex++})`);
          params.push('headed-session');
        }
        if (status === 'completed') setClauses.push('completed_at = COALESCE(completed_at, NOW())');
      }
      for (const [column, value] of [
        ['priority', priority],
        ['title', title],
        ['description', description],
        ['okr_initiative_id', okrInitiativeId],
        ['pr_url', prUrl],
      ]) {
        if (value !== undefined) {
          setClauses.push(`${column} = $${paramIndex++}`);
          params.push(value);
        }
      }
      if (stageResult) {
        setClauses.push(`result = COALESCE(result, '{}'::jsonb) || $${paramIndex++}::jsonb`);
        params.push(JSON.stringify(stageResult));
      }
      if (taskResult !== undefined) {
        setClauses.push(`success_metrics = $${paramIndex++}`);
        params.push(JSON.stringify(taskResult));
      }
      if (setClauses.length === 0) {
        return res.status(400).json({ error: 'No fields to update' });
      }

      if (description) {
        const current = await pool.query(
          'SELECT status, blocked_reason, metadata FROM tasks WHERE id = $1',
          [req.params.id],
        );
        const task = current.rows[0];
        if (task?.status === 'blocked' && task.blocked_reason === 'pre_flight_rejected') {
          setClauses.push("status = 'queued'", 'blocked_reason = NULL', 'blocked_at = NULL', 'blocked_detail = NULL');
          const cleanedMetadata = { ...(task.metadata || {}) };
          delete cleanedMetadata.pre_flight_fail_count;
          delete cleanedMetadata.pre_flight_failed;
          delete cleanedMetadata.pre_flight_issues;
          delete cleanedMetadata.pre_flight_suggestions;
          setClauses.push(`metadata = $${paramIndex++}::jsonb`);
          params.push(JSON.stringify(cleanedMetadata));
        }
      }

      setClauses.push('updated_at = NOW()');
      params.push(req.params.id);
      const result = await pool.query(
        `UPDATE tasks SET ${setClauses.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
        params,
      );
      if (!result.rows.length) {
        return res.status(404).json({ error: 'Task not found', id: req.params.id });
      }
      // 终态收口（lib/task-terminal.js）：动态 SET 写完终态后必经钩子（completed / completed_no_pr 接棒）
      if (isTerminalStatus(result.rows[0].status) && isTerminalStatus(status)) {
        await pool.afterCommit(original => afterTerminalTransition(original, req.params.id, result.rows[0].status, { sessionId: req.headers?.['x-session-id'] || null }));
      }
      if (result.rows[0].status === 'queued') {
        await pool.afterCommit(() => requestDispatchWake('task-queued'));
      } else if (isTerminalStatus(result.rows[0].status) && isTerminalStatus(status)) {
        await pool.afterCommit(() => requestDispatchWake('slot-released'));
      }
      return res.json(result.rows[0]);
    } catch (error) {
      if (isAudioPlanFailure(error) || (error.status && (error.code?.startsWith('canvas_') || error.code === 'agent_repo_unsupported'))) {
        return res.status(error.status).json({ error: error.code });
      }
      if (error.code === 'TOONFLOW_POST_MERGE_COMPLETION_RESERVED' || error.code?.startsWith('DIRECTOR_')) return res.status(422).json({code:error.code,error:error.code});
      if (['PR_NOT_MERGED','PR_MERGE_UNVERIFIED'].includes(error.code)) return res.status(422).json({code:error.code,error:error.message});
      return res.status(500).json({ error: 'Failed to update task', details: error.message });
    }
  }));
}
