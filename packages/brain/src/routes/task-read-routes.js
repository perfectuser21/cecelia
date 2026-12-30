import { isDeepStrictEqual } from 'node:util';
import { readLatestDispatchRoutingReceipt, assertDispatchRoutingReceipt } from '../lib/dispatch-receipt-authority.js';
import { hasScopedManagedCodingAuthority } from '../lib/managed-project-dispatch.js';
import { queueLaneSql } from '../task-queue-lanes.js';
import { parseTaskListQuery } from '../lib/task-list-query.js';
import { attachManagedDelivery } from '../lib/managed-delivery-status.js';
import { verifiedDirectorManagedExit } from '../lib/director-managed-exit-read.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVALID_TASK_ID = { error: 'Invalid task id: must be a UUID' };

export function registerTaskReadRoutes(router, pool, { managedWorkspaceResumeOptions = {}, managedPrCandidateOptions = {}, managedPrShippingOptions = {}, managedPrReviewOptions = {} } = {}) {
  router.get(['/:id/managed-pr-observation','/:id/managed-pr-watch'], async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const run = req.query.run_id;
    if (!UUID_RE.test(req.params.id) || Object.keys(req.query).length !== 1
      || typeof run !== 'string' || !UUID_RE.test(run)) return res.status(400).json({error:'managed_pr_observation_invalid'});
    try {
      const { observeManagedPr, watchManagedPr } = await import('../lib/managed-pr-observation.js');
      const read=req.path.replace(/\/$/,'').endsWith('/managed-pr-watch')?watchManagedPr:observeManagedPr;
      return res.json(await read(pool, req.params.id, run, managedPrCandidateOptions));
    } catch {
      return res.status(409).json({error:'managed_pr_observation_unconfirmed'});
    }
  });
  router.get('/:id/managed-pr-review-completion',async(req,res)=>{
    res.set('Cache-Control','no-store');
    if(!UUID_RE.test(req.params.id)||Object.keys(req.query).join(',')!=='run_id'||!UUID_RE.test(req.query.run_id??''))return res.status(400).json({error:'managed_pr_review_invalid'});
    try {const {readManagedPrReviewCompletion}=await import('../lib/managed-pr-review.js');
      const result=await readManagedPrReviewCompletion(pool,req.params.id,req.query.run_id,managedPrReviewOptions);
      return result?res.json(result):res.status(204).end();
    } catch{return res.status(409).json({error:'managed_pr_review_unconfirmed'});}
  });
  router.get('/:id/managed-pr-review-permit',async(req,res)=>{
    res.set('Cache-Control','no-store');
    if(!UUID_RE.test(req.params.id)||Object.keys(req.query).join(',')!=='run_id'||!UUID_RE.test(req.query.run_id??''))return res.status(400).json({error:'managed_pr_review_invalid'});
    try {const {readManagedPrReviewPermit}=await import('../lib/managed-pr-review.js');
      const result=await readManagedPrReviewPermit(pool,req.params.id,req.query.run_id,managedPrReviewOptions);
      return result?res.json(result):res.status(204).end();
    } catch{return res.status(409).json({error:'managed_pr_review_unconfirmed'});}
  });
  router.get('/:id/managed-pr-shipping-readiness', async (req,res) => {
    res.set('Cache-Control','no-store');
    if (!UUID_RE.test(req.params.id)||Object.keys(req.query).join(',')!=='run_id'||!UUID_RE.test(req.query.run_id??'')) return res.status(400).json({error:'managed_pr_shipping_invalid'});
    try {const {readManagedPrShippingReadiness}=await import('../lib/managed-pr-shipping-readiness.js');
      return res.json(await readManagedPrShippingReadiness(pool,req.params.id,req.query.run_id,managedPrShippingOptions));
    } catch {return res.status(409).json({error:'managed_pr_shipping_unconfirmed'});}
  });
  router.get('/:id/managed-pr-candidate-capability', async (req, res) => {
    res.set('Cache-Control','no-store');
    if (!UUID_RE.test(req.params.id) || Object.keys(req.query).join(',') !== 'run_id'
      || typeof req.query.run_id !== 'string' || !UUID_RE.test(req.query.run_id)) return res.status(400).json({error:'managed_pr_candidate_invalid'});
    try {
      const {readManagedPrCandidateCapability}=await import('../lib/managed-pr-candidate-write.js');
      return res.json(await readManagedPrCandidateCapability(pool,req.params.id,req.query.run_id,managedWorkspaceResumeOptions));
    } catch { return res.status(409).json({error:'managed_pr_candidate_unconfirmed'}); }
  });
  router.get('/:id/managed-pr-candidate', async (req, res) => {
    res.set('Cache-Control','no-store');
    if (!UUID_RE.test(req.params.id) || Object.keys(req.query).join(',') !== 'run_id'
      || typeof req.query.run_id !== 'string' || !UUID_RE.test(req.query.run_id)) return res.status(400).json({error:'managed_pr_candidate_invalid'});
    try {
      const read = managedPrCandidateOptions.readProof ?? (await import('../lib/managed-pr-candidate-proof.js')).readManagedPrCandidate;
      return res.json(await read(pool,req.params.id,req.query.run_id,managedPrCandidateOptions));
    } catch(error) {
      return ['MANAGED_PR_CANDIDATE_UNCONFIRMED','MANAGED_WORKSPACE_RESUME_UNCONFIRMED'].includes(error.code)
        ? res.status(409).json({error:'managed_pr_candidate_unconfirmed'})
        : res.status(503).json({error:'managed_pr_candidate_unavailable'});
    }
  });
  router.get('/:id/managed-workspace-resume', async (req, res) => {
    res.set('Cache-Control','no-store');
    if (!UUID_RE.test(req.params.id) || Object.keys(req.query).join(',') !== 'run_id'
      || typeof req.query.run_id !== 'string' || !UUID_RE.test(req.query.run_id)) return res.status(400).json({error:'managed_workspace_resume_invalid'});
    try {
      const {readManagedWorkspaceResume}=await import('../lib/managed-workspace-resume-read.js');
      const manifest=await readManagedWorkspaceResume(pool,req.params.id,req.query.run_id,managedWorkspaceResumeOptions);
      return manifest ? res.json(manifest) : res.status(204).end();
    } catch(error) {
      return error.code==='MANAGED_WORKSPACE_RESUME_UNCONFIRMED'
        ? res.status(409).json({error:'managed_workspace_resume_unconfirmed'})
        : res.status(503).json({error:'managed_workspace_resume_unavailable'});
    }
  });
  // GET /tasks — 列出任务
  router.get('/', async (req, res) => {
    const parsed = parseTaskListQuery(req.query, { defaultLimit: 200 });
    if (!parsed.ok) return res.status(parsed.status).json(parsed.body);
    try {
      const { status, limit } = parsed;
      const { area_id, project_id, task_type, journey_id, offset = '0' } = req.query;

      const conditions = [];
      const params = [];
      let paramIndex = 1;

      if (status) {
        conditions.push(`status = $${paramIndex++}`);
        params.push(status);
      }
      if (area_id) {
        conditions.push(`area_id = $${paramIndex++}`);
        params.push(area_id);
      }
      if (project_id) {
        conditions.push(`project_id = $${paramIndex++}`);
        params.push(project_id);
      }
      if (task_type) {
        conditions.push(`task_type = $${paramIndex++}`);
        params.push(task_type);
      }
      // journey_id 存于 payload JSONB（tasks 表无顶层 journey_id 列），不能当普通列名处理
      if (journey_id) {
        conditions.push(`payload->>'journey_id' = $${paramIndex++}`);
        params.push(journey_id);
      }

      let query = `SELECT id, title, status, priority, task_type, project_id, area_id,
                          claimed_by, executor_kind, created_at, completed_at, updated_at,
                          ${queueLaneSql('tasks')} AS queue_lane
                   FROM tasks`;
      if (conditions.length > 0) {
        query += ' WHERE ' + conditions.join(' AND ');
      }
      query += ` ORDER BY created_at DESC LIMIT $${paramIndex++} OFFSET $${paramIndex++}`;
      params.push(limit, parseInt(offset));

      const result = await pool.query(query, params);
      await attachManagedDelivery(pool, result.rows);
      res.json(result.rows);
    } catch (err) {
      res.status(500).json({ error: 'Failed to list tasks', details: err.message });
    }
  });

  // GET /tasks/:id — 获取单个 task
  router.get('/:id', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json(INVALID_TASK_ID);
    try {
      const result = await pool.query(
        'SELECT * FROM tasks WHERE id = $1',
        [req.params.id]
      );
      if (!result.rows.length) {
        return res.status(404).json({ error: 'Task not found', id: req.params.id });
      }
      const task = result.rows[0];
      if (req.query.director_scope_run !== undefined) {
        const run = req.query.director_scope_run;
        if (typeof run !== 'string' || !UUID_RE.test(run) || task.task_type !== 'codex_dev'
          || task.status !== 'in_progress' || task.payload?.current_run_id !== run) {
          return res.status(409).json({ error: 'director_scope_identity_invalid' });
        }
        const route = await readLatestDispatchRoutingReceipt(pool, task);
        const bound = route?.evidence?.director_coding_scope, current = task.payload?.director_coding_scope;
        const restricted = bound?.domain_version != null || current?.domain_version != null
          || task.payload?.branch?.startsWith('cp-f1scope-');
        const selection = route?.evidence?.director_model_selection;
        const directorSelection = task.payload?.service_tier !== undefined || String(task.payload?.model).endsWith('-astra')
          || selection !== undefined || task.payload?.director_request_options !== undefined
          || (task.payload?.director_request === true && ['model','reasoning_effort','coding_task_type'].some(key => Object.hasOwn(task.payload,key)));
        if (restricted || directorSelection) {
          if (!route) return res.status(409).json({ error: 'director_scope_route_missing' });
          try { assertDispatchRoutingReceipt(task, route); }
          catch { return res.status(409).json({ error: 'director_scope_route_invalid' }); }
        }
        if (restricted) {
          if (!isDeepStrictEqual(bound, current) || bound?.domain_version !== 1
            || !await hasScopedManagedCodingAuthority(pool, task)) {
            return res.status(409).json({ error: 'director_scope_unavailable' });
          }
        }
        task.director_scope_authority = { run_id: run, scope: restricted ? bound : null, ...(selection && { model_selection: selection }) };
      }
      // Director 在持有任务行锁的完成事务内回读结果。执行权探测会再次请求该锁。
      if (task.project_id && req.query.director_project === task.project_id && Object.keys(req.query).length === 1) {
        const exit = await verifiedDirectorManagedExit(pool, task, task.project_id);
        if (exit) task.managed_coding_exit = exit;
        if ((exit && !exit.candidate_registered && task.payload?.director_request===true) || task.result?.historical_delivery) {
          const {readHistoricalDelivery}=await import('../lib/historical-delivery.js');
          const historical=await readHistoricalDelivery(pool,task);
          if(historical)task.historical_delivery=historical;
        }
        if (task.result?.ship_candidate) {
          const { directorMerge } = await import('../lib/director-delivery.js');
          const { readCompletionPr } = await import('../lib/task-completion-pr.js');
          task.director_merge = await directorMerge(task, readCompletionPr).catch(() => null);
        }
      } else {
        await attachManagedDelivery(pool, [task], { inspect: true });
      }
      res.json(task);
    } catch (err) {
      if (err.code === '22P02') return res.status(400).json(INVALID_TASK_ID);
      res.status(500).json({ error: 'Failed to get task', details: err.message });
    }
  });

  // GET /tasks/:id/chain — 接力棒：这条任务所在的整条链（根 / 有序子任务 / 交接日志）。
  // 给人看也给下一个大脑看：根目标 + 每棒做到哪 + 最近 handoff。
  router.get('/:id/chain', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json(INVALID_TASK_ID);
    try {
      const { getChainContext } = await import('../handoff.js');
      const ctx = await getChainContext({ pool }, req.params.id, { limit: 10 });
      if (!ctx) return res.status(404).json({ error: 'Task not found', id: req.params.id });
      let children;
      let logRows;
      if (ctx.root.kind === 'project') {
        // 新路径：根 = projects 行（棒1，决策 ee4842a6/3feeae3e）。children/log 按 project_id 取，
        // 不走旧的 parent_task_id 递归（root.id 是 projects.id，不是 task id）。
        ({ rows: children } = await pool.query(
          `SELECT id, title, status, task_type, sequence_no, completed_at,
                  result->'handoff'->'verdict' AS verdict,
                  (result->'handoff'->'done'->>0) AS last_done,
                  result->'handoff'->'next_steps' AS next_steps
             FROM tasks WHERE project_id = $1::uuid AND task_type <> 'project'
            ORDER BY sequence_no NULLS LAST, created_at`,
          [ctx.root.id]
        ));
        ({ rows: logRows } = await pool.query(
          `SELECT e AS entry FROM tasks t,
                jsonb_array_elements(COALESCE(t.result->'handoff_log', '[]'::jsonb)) e
           WHERE t.project_id = $1::uuid AND t.task_type <> 'project'
           ORDER BY e->>'at' DESC LIMIT 50`,
          [ctx.root.id]
        ));
      } else {
        ({ rows: children } = await pool.query(
          `SELECT id, title, status, task_type, sequence_no, completed_at,
                  result->'handoff'->'verdict' AS verdict,
                  (result->'handoff'->'done'->>0) AS last_done,
                  result->'handoff'->'next_steps' AS next_steps
             FROM tasks WHERE parent_task_id = $1::uuid
            ORDER BY sequence_no NULLS LAST, created_at`,
          [ctx.root.id]
        ));
        ({ rows: logRows } = await pool.query(
          `WITH RECURSIVE down AS (
             SELECT id, 0 AS depth FROM tasks WHERE id = $1::uuid
             UNION ALL
             SELECT t.id, down.depth + 1 FROM tasks t JOIN down ON t.parent_task_id = down.id WHERE down.depth < 12
           )
           SELECT e AS entry FROM tasks t JOIN down d ON d.id = t.id,
                jsonb_array_elements(COALESCE(t.result->'handoff_log', '[]'::jsonb)) e
            ORDER BY e->>'at' DESC LIMIT 50`,
          [ctx.root.id]
        ));
      }
      res.json({
        root: ctx.root,
        self: ctx.self,
        is_chained: ctx.is_chained,
        position: ctx.position,
        children,
        log: logRows.map((r) => r.entry),
        recent_handoffs: ctx.recent,
      });
    } catch (err) {
      res.status(500).json({ error: 'Failed to get chain', details: err.message });
    }
  });
}
