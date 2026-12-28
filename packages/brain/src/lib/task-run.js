/**
 * run 原语：一次执行 = 一行 task_runs（链 bf5088a3 棒1，任务 66db3dfb）。
 *
 * 本文件是全仓【唯一】写 task_runs 的入口（INSERT / UPDATE 都只许出现在这里，
 * task-run-single-writer-guard.test.js 机械扫 src 钉死）。任何执行路径（dispatcher /
 * executor / openclaw-agent-executor / 回执通道 / kernel 终态）都经 startRun / finishRun 留痕。
 *
 * 语义（合同 contract-draft 摘要）：
 *   - run_id 是幂等键（migration 059 UNIQUE idx_task_runs_run_id）：同一次执行重复 startRun
 *     只留一行（ON CONFLICT DO NOTHING）。
 *   - finishRun 只补终态：WHERE ended_at IS NULL，已终态不覆盖（DB 为真相源，不许伪造/改写终态）。
 *   - 无终态回执 → 行保持 running，由日报裸跑/悬挂检测暴露；绝不超时猜 failed/success。
 *   - fail-open：留痕失败只 console.warn，永不抛，永不拖垮执行主链（旁路）。
 *   - 状态枚举以 059 注释为准：running / success / failed / timeout / cancelled
 *     （散文里的 succeeded 归一到 success）。
 *
 * 纯逻辑函数（normalizeRunStatus / buildRunContext / buildRunResult / detectBareRuns）
 * 不碰 DB，可直接单测；DB 函数默认走 db.js 的 pool（动态 import，纯逻辑测试不必连库），
 * 也可经 deps.pool 注入（openclaw-agent-executor 等已持有 pool 的调用方）。
 */
import {FAILURE_STATUSES,sanitizeWorkflowFailure} from './workflow-failure.js';
import {normalizeRunStatus, buildRunContext, buildRunResult, extractStageReceipt} from './task-run-fields.js';
export {normalizeRunStatus, buildRunContext, buildRunResult, extractStageReceipt, detectBareRuns} from './task-run-fields.js';
import {commonRunnerExecutionContext,commonRunnerLaunch} from './common-runner-identity.js';

/** 调用方持有原任务与容量事务；预约运行和任务身份在同一事务内写入。 */
export async function reserveManagedWorkspaceRun({taskId,runId,claimer,claimEpoch},{transactionClient:db}={}) {
  if(!db?.query||!taskId||!runId||!claimer||!claimEpoch)throw Error('workspace_run_reservation_unconfirmed');
  const saved=await db.query(`INSERT INTO task_runs(task_id,run_id,status,context,result)
    SELECT t.id,$2,'running',$5::jsonb,'{}'::jsonb FROM tasks t
    WHERE t.id=$1 AND t.status='in_progress' AND t.claimed_by=$3 AND t.claimed_at=$4::timestamptz
      AND t.payload->>'current_run_id'=$2 RETURNING id`,
  [taskId,runId,claimer,claimEpoch,{workspace_resume_reserved:true}]);
  if(saved.rowCount!==1)throw Error('workspace_run_reservation_unconfirmed');
  return saved.rows[0];
}

/** 保存 Fleet 已验签的原始回执；只允许匹配原认领及尚未落账的运行。 */
export async function recordManagedWorkspaceLaunch({taskId,runId,claimer,claimEpoch,receipt},{transactionClient:db}={}) {
  const valid=(receipt?.schema_version==='fleet-coding-start/v1'&&['accepted','already_accepted'].includes(receipt.status))
    ||(receipt?.schema_version==='fleet-coding-inspect/v1'&&['submitted','running','exited'].includes(receipt.status));
  if(!db?.query||!taskId||!runId||!claimer||!claimEpoch||!valid||receipt.task_id!==taskId||receipt.run_id!==runId)
    throw Error('workspace_run_launch_unconfirmed');
  const saved=await db.query(`UPDATE task_runs r SET context=context||jsonb_build_object('coding_launch',$3::jsonb)
    FROM tasks t WHERE r.task_id=$1 AND r.run_id=$2 AND r.status='running' AND r.ended_at IS NULL
    AND r.context->'workspace_resume_reserved'='true'::jsonb AND NOT (r.context ? 'coding_launch')
    AND t.id=r.task_id AND t.status='in_progress' AND t.claimed_by=$4 AND t.claimed_at=$5::timestamptz
    AND t.payload->>'current_run_id'=$2 AND t.payload->>'branch'=$3::jsonb->>'branch'
    AND t.payload->>'base_repo'=$3::jsonb->>'repo' RETURNING r.id`,[taskId,runId,receipt,claimer,claimEpoch]);
  return saved.rowCount===1;
}

export async function recordPendingCodingExit(db, record) {
  const saved = await db.query(`
    UPDATE task_runs SET result=COALESCE(result,'{}'::jsonb) || $3::jsonb, updated_at=NOW()
    WHERE task_id=$1 AND run_id=$2 AND status='running' AND ended_at IS NULL
      AND result->'managed_coding_exit' IS NULL`,
  [record.task_id, record.run_id, { managed_coding_exit: record }]);
  if (saved.rowCount !== 1) throw new Error('managed_coding_exit_run_changed');
}

/** 原adapter首次创建的未启动标记只消费一次；调用方必须持原授权事务。 */
export async function reserveCommonRunnerWorkerRoute({taskId,runId,route,identity,nonce},{transactionClient:db}={}) {
  if(!db?.query)throw Error('common_runner_route_transaction_required');
  const scope=identity?commonRunnerExecutionContext({...identity,worker_route:route??null},nonce):{common_runner_worker_route:route??null};
  const marker={schema_version:'common-runner-worker-reservation/v1',state:'unlaunched',task_id:taskId,run_id:runId};
  const saved=await db.query(`UPDATE task_runs r SET context=(context-'common_runner_worker_reservation')||$3::jsonb
    WHERE r.task_id=$1 AND r.run_id=$2 AND r.status='running' AND r.ended_at IS NULL
    AND r.context->>'source'='workflow-common-runner' AND r.context->'common_runner_worker_reservation'=$4::jsonb
    AND NOT(r.context?'common_runner_worker_route') AND EXISTS(SELECT 1 FROM run_definition_bindings b
      WHERE b.task_run_id=r.id AND b.run_id=r.run_id AND b.source_kind='internal' AND b.workflow_id=r.workflow_id)
    RETURNING r.id`,[taskId,runId,JSON.stringify(scope),JSON.stringify(marker)]);
  if(saved.rowCount!==1)throw Error('common_runner_worker_route_unproven');
  return saved.rows[0];
}
/** 只接受认证未启动回执/原授权重试，按原nonce消费服务端启动槽。 */
export async function transitionCommonRunnerLaunch({taskId,runId,from,to,oldNonce,nonce},{transactionClient:db}={}) {
  if(!db?.query||!['reserved:not_started','not_started:reserved'].includes(from+':'+to))throw Error('common_runner_launch_transition_unproven');
  commonRunnerLaunch({common_runner_launch:{protocol:'common-runner-launch/v1',state:from,nonce:oldNonce}});commonRunnerLaunch({common_runner_launch:{protocol:'common-runner-launch/v1',state:to,nonce}});const saved=await db.query(`UPDATE task_runs SET context=jsonb_set(context,'{common_runner_launch}',$3::jsonb) WHERE task_id=$1 AND run_id=$2 AND status='running' AND ended_at IS NULL AND context->'common_runner_launch'=$4::jsonb RETURNING id`,[taskId,runId,JSON.stringify({protocol:'common-runner-launch/v1',state:to,nonce}),JSON.stringify({protocol:'common-runner-launch/v1',state:from,nonce:oldNonce})]);
  if(saved.rowCount!==1)throw Error('common_runner_launch_transition_unproven');return saved.rows[0];
}
/** 保存已由可信 Fleet 验证的原运行交付授权。调用方须持原任务锁。 */
export async function recordWorkspaceShippingAuthority({ taskId, runId, authorization }, { transactionClient: db } = {}) {
  if (!db?.query || authorization?.task_id !== taskId || authorization.run_id !== runId) {
    throw Error('workspace_shipping_authority_transaction_required');
  }
  const { rows: [saved] } = await db.query(`
    UPDATE task_runs SET context = jsonb_set(context, '{workspace_shipping_authority}', $3::jsonb)
     WHERE task_id = $1 AND run_id = $2 AND status = 'running' AND ended_at IS NULL
       AND NOT (context ? 'workspace_shipping_authority')
     RETURNING context->'workspace_shipping_authority' AS authorization
  `, [taskId, runId, authorization]);
  if (!saved) return null;
  const { rowCount } = await db.query(`
    INSERT INTO task_events(task_id, event_type, payload, created_at)
     VALUES($1, 'workspace_shipping_authorized', $2::jsonb, NOW())
  `, [taskId, saved.authorization]);
  if (rowCount !== 1) throw Error('workspace_shipping_authority_event_unconfirmed');
  return saved.authorization;
}

/** 已结算且从未启动的只读调查，保留原运行回执。调用方须持其 Task 行锁。 */
export async function recordRejectedInvestigationPreflight({taskId, request, host, investigation, receipt}, {transactionClient:db}={}) {
  if (!db?.query || !taskId || request?.task_id!==taskId || !request.run_id
      || receipt?.run_id!==request.run_id || receipt.status!=='rejected' || receipt.launch_state!=='not_started') {
    throw Error('native_agent_investigation_retry_unconfirmed');
  }
  const expected={task_id:taskId,run_id:request.run_id,input_digest:request.input_digest,
    request_nonce:request.request_nonce,host};
  const context={...expected,resource_bound:false,account_ref:request.account_ref,investigation};
  const settlement={...expected,protocol:'native-agent-resource-settlement/v1',basis:'not-started',devices:[]};
  const saved=await db.query(`
    UPDATE task_runs AS prior SET result=prior.result||jsonb_build_object('native_agent_preflight_receipt',$3::jsonb),updated_at=NOW()
     WHERE prior.task_id=$1 AND prior.run_id=$2 AND prior.status='failed' AND prior.ended_at IS NOT NULL
       AND prior.context->>'source'='native-agent' AND prior.context->'native_agent'=$4::jsonb
       AND prior.result->>'actor'='native-agent' AND prior.result->'native_agent_resource_settlement'=$5::jsonb
       AND prior.error_message=$6 AND NOT (prior.result ? 'native_agent_preflight_receipt')
       AND NOT EXISTS (SELECT 1 FROM device_locks WHERE locked_by=prior.task_id::text)
       AND NOT EXISTS (SELECT 1 FROM tasks WHERE parent_task_id=prior.task_id)
       AND NOT EXISTS (SELECT 1 FROM task_runs other WHERE other.task_id=prior.task_id AND other.id<>prior.id
         AND (other.ended_at IS NULL OR (other.context->>'source'='native-agent'
           AND NOT COALESCE(other.result ? 'native_agent_preflight_receipt',false))))
    RETURNING prior.id`,[taskId,request.run_id,JSON.stringify(receipt),context,settlement,receipt.error??'native_agent_preflight_rejected']);
  return saved.rowCount===1;
}

/** 回执里 status 的松散写法（'AI Done' 等）→ normalizeRunStatus 认识的词。 */
const CALLBACK_STATUS_ALIASES = Object.freeze({
  'AI Done': 'completed',
  'AI Failed': 'failed',
  'AI Quota Exhausted': 'quota_exhausted',
});

async function resolvePool(deps) {
  if (deps?.pool) return deps.pool;
  return (await import('../db.js')).default;
}

// CASE（而非 WHERE 的求值顺序）守住 UUID cast：坏 payload 不能让普通运行丢账。
const WORKFLOW_UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
function workflowIdentitySql(json) {
  return `CASE WHEN jsonb_typeof(${json}->'workflow_id')='string'
    AND ${json}->>'workflow_id' ~ '${WORKFLOW_UUID_PATTERN}'
    THEN (${json}->>'workflow_id')::uuid END`;
}

const WORKFLOW_SNAPSHOT_KEYS = ['workflow_version', 'definition_version_id', 'source_revision',
  'control_source_revision', 'phone_serial', 'batch_task_id', 'attempt'];
const WORKFLOW_START_FALLBACKS = {
  workflow_version: ",to_jsonb(w)->'version'",
  definition_version_id: ",t.payload->'workflow_definition_version_id',to_jsonb(w)->'current_definition_version_id'",
  batch_task_id: ",t.payload->'original_scope'->'origin_batch_task_id'",
};

/** 只接收同一次运行的结构化回执；控制台文本和其它尝试不能充当版本证据。 */
export function extractWorkflowRunReceipt(stdout, runId, taskId, options={}) {
  if (typeof stdout !== 'string' || typeof runId !== 'string' || !runId) return null;
  const candidates = [stdout.trim(), ...stdout.split('\n').reverse().map(line => line.trim())];
  for (const candidate of candidates) {
    let receipt;
    try { receipt = JSON.parse(candidate); } catch { continue; }
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) continue;
    if(options.rejectSuccess&&['completed','success','succeeded','pass'].includes(receipt.status))continue;
    const receiptRunId = receipt.run_id ?? receipt.runId;
    const receiptTaskId = receipt.task_id ?? receipt.taskId;
    if (receiptRunId !== undefined && receiptRunId !== runId) continue;
    if (receiptTaskId !== undefined && taskId !== undefined && receiptTaskId !== taskId) continue;
    if (receiptRunId === undefined && (taskId === undefined || receiptTaskId !== taskId)) continue;
    if (['run_id','runId'].some(k=>receipt[k]!=null&&receipt[k]!==runId)
      ||['task_id','taskId'].some(k=>receipt[k]!=null&&taskId!=null&&receipt[k]!==taskId))continue;
    if ([['workflow_id',options.workflowId],['serial',options.phoneSerial],['phone_serial',options.phoneSerial],['source_revision',options.sourceRevision]]
      .some(([key,expected])=>expected!=null&&receipt[key]!=null&&receipt[key]!==expected))continue;
    if(receipt.failure&&options.requireFailureIdentity&&(receiptRunId!==runId||receiptTaskId!==taskId
      ||[['workflow_id',options.workflowId],['source_revision',options.sourceRevision]].some(([key,expected])=>expected!=null&&receipt[key]!==expected)
      ||options.phoneSerial!=null&&(receipt.serial??receipt.phone_serial)!==options.phoneSerial))continue;
    const snapshot = {};
    for (const key of ['status', 'source_revision', 'control_source_revision', 'workflow_id', 'phone_serial', 'batch_task_id']) {
      if (typeof receipt[key] === 'string' && receipt[key].trim()) snapshot[key] = receipt[key];
    }
    if(typeof receipt.serial==='string'&&receipt.serial.trim())snapshot.phone_serial=receipt.serial;
    if(FAILURE_STATUSES.has(receipt.status)){
      const failure=sanitizeWorkflowFailure(receipt.failure,options.env);
      if(failure)snapshot.failure=failure;
    }
    if (Object.keys(snapshot).length) return snapshot;
  }
  return null;
}

async function resolveEmit(deps) {
  if (deps?.emit) return deps.emit;
  return (await import('../event-bus.js')).emit;
}

/**
 * run 终态单点广播（棒3a 判定入口）：五条执行路径都经 finishRun，这里一处 emit 覆盖全部。
 * 订阅方（business-probe-judge 等）拿 RETURNING 回来的合并 result（含棒1 写入的 stage/probes）。
 * fail-open：事件失败只 warn，finishRun 返回值不受影响。
 */
async function emitRunFinished(row, runId, deps) {
  try {
    const emit = await resolveEmit(deps);
    await emit('run.finished', 'task-run', {
      runId: String(runId),
      taskId: row.task_id,
      status: row.status,
      result: row.result,
    });
  } catch (err) {
    console.warn(`[task-run] run.finished emit failed (non-fatal) run=${runId}: ${err.message}`);
  }
}

/**
 * 一次执行开始：落一行 running（幂等）。
 * fail-open：DB 错误 / 参数缺失都只 warn 并返回 null，绝不抛。
 *
 * @param {{taskId: string, runId: string, source: string, context?: object}} input
 * @param {{pool?: {query: Function}}} [deps]
 * @returns {Promise<{id: string|null, run_id: string, created: boolean}|null>}
 */
export async function startRun({ taskId, runId, source, context, definition } = {}, deps = {}) {
  // 显式声明固定定义的执行在首个副作用前必须落账成功；普通历史调用保留原语义。
  if(definition!==undefined)return startDefinedRun({taskId,runId,source,context,definition},deps);
  try {
    if (!taskId || !runId) throw new Error('startRun requires taskId and runId');
    const ctx = buildRunContext({ ...(context || {}), source });
    const pool = await resolvePool(deps);
    const ins = await pool.query(
      `INSERT INTO task_runs (task_id, run_id, status, context, workflow_id)
       SELECT t.id, $2, 'running',
         $3::jsonb || jsonb_build_object('task_type',t.task_type) ||
         CASE WHEN w.id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('workflow_snapshot',
           jsonb_build_object('workflow_id',w.id,
             ${WORKFLOW_SNAPSHOT_KEYS.map(key => `'${key}',COALESCE($3::jsonb->'workflow_snapshot'->'${key}',
               t.payload->'workflow_snapshot'->'${key}',t.payload->'${key}'${WORKFLOW_START_FALLBACKS[key] || ''})`).join(',')}
           )) END,
         w.id
       FROM tasks t LEFT JOIN workflows w ON w.id=${workflowIdentitySql('t.payload')}
         AND (NOT COALESCE($3::jsonb->'workflow_snapshot' ? 'workflow_id',false) OR
           ${workflowIdentitySql("($3::jsonb->'workflow_snapshot')")}=w.id)
         AND (NOT COALESCE(t.payload->'workflow_snapshot' ? 'workflow_id',false) OR
           ${workflowIdentitySql("(t.payload->'workflow_snapshot')")}=w.id)
       WHERE t.id=$1
       ON CONFLICT (run_id) DO NOTHING
       RETURNING id, run_id`,
      [taskId, String(runId), JSON.stringify(ctx)],
    );
    if (ins?.rows?.length) return { id: ins.rows[0].id, run_id: ins.rows[0].run_id, created: true };
    const existing = await pool.query('SELECT id, run_id FROM task_runs WHERE run_id = $1', [String(runId)]);
    const row = existing?.rows?.[0];
    return { id: row?.id ?? null, run_id: String(runId), created: false };
  } catch (err) {
    console.warn(`[task-run] startRun failed (non-fatal) task=${taskId} run=${runId}: ${err.message}`);
    return null;
  }
}

async function startDefinedRun({taskId,runId,source,context,definition},deps){
  if(!taskId||!runId||!definition||typeof definition!=='object')throw Error('固定定义起跑缺少任务、运行或版本');
  const definition_preflight=Object.fromEntries(['release_id','workflow_definition_version_id','snapshot_sha256','runtime_snapshot_sha256','attempt_key']
    .filter(key=>definition[key]!==undefined).map(key=>[key,definition[key]]));
  const ctx=buildRunContext({...context,source,definition_preflight});
  const pool=await resolvePool(deps),client=deps.transactionClient ?? await pool.connect();
  const ownsTransaction=!deps.transactionClient;
  try{
    if(ownsTransaction)await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,515))',[String(runId)]);
    const inserted=await client.query(`INSERT INTO task_runs(task_id,run_id,status,context,workflow_id)
      VALUES($1,$2,'running',$3,$4) ON CONFLICT(run_id) DO NOTHING RETURNING *`,[taskId,String(runId),ctx,definition.workflow_id]);
    const run=inserted.rows[0]||(await client.query('SELECT * FROM task_runs WHERE run_id=$1',[String(runId)])).rows[0];
    if(!run||run.task_id!==taskId||run.workflow_id!==definition.workflow_id)throw Error('固定运行已属于另一个任务或Workflow');
    const {bindRunDefinitionInTransaction}=await import('./run-definition-binding.js');
    const fixed=await bindRunDefinitionInTransaction(client,String(runId),{...definition,source_kind:'internal',task_run_id:run.id});
    if(ownsTransaction)await client.query('COMMIT');return {id:run.id,run_id:run.run_id,created:inserted.rows.length>0,binding:fixed.binding};
  }catch(error){if(ownsTransaction)await client.query('ROLLBACK');throw error;}finally{if(ownsTransaction)client.release();}
}

/**
 * 一次执行结束：补 ended_at / 终态 / exit code / 产物引用。已终态的 run 不覆盖。
 * status 为 running 或未知 → 不动（只认真实终态，绝不据不明状态伪造终态）。
 *
 * 成功补终态（updated=true）后单点发 run.finished 事件（deps.emit 可注入；默认 event-bus）。
 *
 * result 入参（可选）是调用方提炼好的附加字段（如回执的 stage/metrics），与 exit_code/artifacts 合并，
 * 后者优先；SQL 侧 `COALESCE(result,'{}') || $3` 再与已有 result 合并。
 *
 * @param {{runId: string, status: string, exitCode?: number, artifacts?: any, error?: string, result?: object}} input
 * @param {{pool?: {query: Function}, emit?: Function}} [deps]
 * @returns {Promise<{updated: boolean}>}
 */
export async function finishRun({ taskId, runId, status, exitCode, artifacts, error, result: extra = {} } = {}, deps = {}) {
  try {
    if (!runId) throw new Error('finishRun requires runId');
    const finalStatus = normalizeRunStatus(status);
    if (finalStatus === 'running') return { updated: false };
    const base = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {};
    const result = { ...base, ...buildRunResult({ exitCode, artifacts }) };
    if (deps.preserveExistingArtifacts) delete result.artifacts;
    const pool = await resolvePool(deps);
    const upd = await pool.query(
      `UPDATE task_runs
          SET status = $2,
              ended_at = NOW(),
              result = COALESCE(result, '{}'::jsonb) || $3::jsonb,
              error_message = COALESCE($4, error_message),
              updated_at = NOW()
        WHERE run_id = $1 AND ended_at IS NULL${taskId ? ' AND task_id = $5::uuid' : ''}
        RETURNING id, task_id, status, result`,
      [String(runId), finalStatus, JSON.stringify(result), error ? String(error).slice(0, 500) : null, ...(taskId ? [taskId] : [])],
    );
    const row = upd?.rows?.[0];
    if (row) await emitRunFinished(row, runId, deps);
    return { updated: Boolean(row) };
  } catch (err) {
    if (deps.strict) throw err;
    console.warn(`[task-run] finishRun failed (non-fatal) run=${runId}: ${err.message}`);
    return { updated: false };
  }
}

/**
 * 执行入口留痕（executor 漏斗 / dispatcher 兜底共用）：一次「触发执行」的返回值 → run 行。
 *
 *   - 触发失败（success !== true）不留 run：没有执行发生，谈不上裸跑。
 *   - 有 runId：startRun 幂等（executor 漏斗先落，dispatcher 兜底再调只是 no-op）。
 *   - internal handler（Brain 内联同步跑完、无 runId）：合成确定性 runId 落一行并立即 finish 成功，
 *     否则这类执行有 dispatched 事件却永远无 run，会被裸跑检测长期误报。
 *   - 其余 success 却无 runId 的返回（异常形状）：合成 runId 落 running 行、context.synthetic=true，
 *     不猜终态，日报悬挂检测可见。
 *
 * fail-open，永不抛。
 * @returns {Promise<string|null>} 实际使用的 runId
 */
export async function startRunForExecResult({ task, execResult, source }, deps = {}) {
  try {
    if (!task?.id || execResult?.success !== true) return null;
    const context = { task_type: task.task_type };
    if (execResult.executor) context.executor = execResult.executor;
    if (execResult.codingLaunch) context.coding_launch = execResult.codingLaunch;
    const hasRunId = typeof execResult.runId === 'string' && execResult.runId.trim() !== '';
    if (hasRunId) {
      await startRun({ taskId: task.id, runId: execResult.runId, source, context }, deps);
      return execResult.runId;
    }
    const kind = execResult.internal ? 'internal' : 'dispatch';
    const runId = `${kind}-${task.id}-${new Date().toISOString().slice(0, 16)}`;
    const started = await startRun(
      { taskId: task.id, runId, source, context: { ...context, synthetic: true } },
      deps,
    );
    if (started?.created && execResult.internal) {
      await finishRun({ runId, status: 'completed', artifacts: execResult.action ? [`action:${execResult.action}`] : [] }, deps);
    }
    return runId;
  } catch (err) {
    console.warn(`[task-run] startRunForExecResult failed (non-fatal) task=${task?.id}: ${err.message}`);
    return null;
  }
}

/**
 * stage 回执的 stage_status → run 终态（任务 8e5521ae）。
 *   completed → success；failed → failed；
 *   blocked → success + result.blocked=true：blocked 是执行机的正常退让（无素材 / 频控 / 前置未满足），
 *   不是故障，日报裸跑与失败统计不应把它当 failed；也不用 cancelled——run 确实跑完了，只是选择不动。
 * 未知 / 缺失 → null（不猜终态，只补行）。
 */
const STAGE_STATUS_MAP = Object.freeze({
  completed: { status: 'completed' },
  failed: { status: 'failed' },
  blocked: { status: 'completed', blocked: true },
});

/**
 * 回执通道（execution-callback 等脚本步/设备回调）→ run 原语：
 * 保证该 run_id 的行存在（startRun 幂等 upsert），终态回执再 finishRun 补齐。
 * 同一次执行始终一行。无 run_id 的回执无从关联，直接跳过。
 *
 * stage 回执语义（任务 8e5521ae，09-27 06:00 生产批实证）：执行机每个 stage 结束发
 * `{status:'in_progress', run_id:'<run>__aN.<stage>', result:{stage, stage_status, …}}`，只有 finalize
 * 才发终态。任务级 status 非终态 **且 result.stage 为字符串** ⇒ 该 stage 的 run 已结束、任务继续：
 * startRun 后立即按 stage_status 映射 finishRun（否则四行 status=running 永不结束，run.finished
 * 从不 emit，判定器从不运行）。无 result.stage 的中间态回执保持只补行。任务本身的状态由
 * normalizeCallbackStatus 决定（in_progress 不置终态），本函数只写 task_runs。
 *
 * @param {{taskId: string, runId?: string, status?: string, exitCode?: number, result?: any,
 *          prUrl?: string, error?: string, source?: string}} input
 */
export async function recordRunFromCallback(
  { taskId, runId, status, exitCode, result, prUrl, error, source = 'execution-callback' } = {},
  deps = {},
) {
  if (!taskId || !runId) return { skipped: true };
  const raw = typeof status === 'string' ? status.trim() : '';
  const alias = CALLBACK_STATUS_ALIASES[raw] ?? raw;
  let runStatus;
  let stageBlocked = false;
  try {
    runStatus = normalizeRunStatus(alias);
  } catch {
    // in_progress / pending_postdeploy 等中间态回执：默认只保证行存在，不结束。
    runStatus = 'running';
  }
  if (runStatus === 'running' && result && typeof result === 'object' && typeof result.stage === 'string') {
    const mapped = STAGE_STATUS_MAP[String(result.stage_status ?? '').trim()];
    if (mapped) {
      runStatus = normalizeRunStatus(mapped.status);
      stageBlocked = Boolean(mapped.blocked);
    }
  }
  const started = await startRun({ taskId, runId, source }, deps);
  if (deps.requireTaskOwner) {
    const pool = await resolvePool(deps);
    const owner = await pool.query('SELECT task_id FROM task_runs WHERE run_id = $1', [String(runId)]);
    if (owner.rows.length !== 1 || String(owner.rows[0].task_id) !== String(taskId)) throw new Error('task run ownership conflict');
  }
  if (runStatus === 'running') return { started, finished: { updated: false } };
  const artifacts = [];
  if (result && typeof result === 'object' && result.artifacts !== undefined) {
    artifacts.push(...[].concat(result.artifacts));
  }
  const pr = prUrl || (result && typeof result === 'object' ? result.pr_url : null);
  if (pr) artifacts.push(pr);
  // 账本 stage/metrics/evidence/probes 随终态回执进 task_runs.result（棒1 回执线）
  const receipt = extractStageReceipt(result);
  if (stageBlocked) receipt.blocked = true;
  const finished = await finishRun(
    { runId, status: runStatus, exitCode, artifacts, error: runStatus === 'success' ? undefined : error, result: receipt },
    deps,
  );
  return { started, finished };
}

/**
 * 裸跑检测：窗口内有 dispatched 事件、却没有对应 run 行（run 允许比事件早开始 5 分钟，
 * 覆盖「先起 run 再记 dispatched」的顺序）的 task。晨报据此标 AMBER。
 *
 * @param {{query: Function}} pool
 * @param {{windowMinutes?: number}} [opts]
 * @returns {Promise<Array<{task_id: string, dispatched_at: Date}>>}
 */
export async function findBareRuns(pool, { windowMinutes = 60 } = {}) {
  const mins = Number.isFinite(Number(windowMinutes)) && Number(windowMinutes) > 0 ? Number(windowMinutes) : 60;
  const { rows } = await pool.query(
    `SELECT de.task_id, MIN(de.created_at) AS dispatched_at
       FROM dispatch_events de
      WHERE de.event_type = 'dispatched'
        AND de.task_id IS NOT NULL
        AND de.created_at > NOW() - make_interval(mins => $1::int)
        AND NOT EXISTS (
          SELECT 1 FROM task_runs tr
           WHERE tr.task_id = de.task_id
             AND tr.started_at >= de.created_at - INTERVAL '5 minutes'
        )
      GROUP BY de.task_id
      ORDER BY MIN(de.created_at) ASC`,
    [Math.floor(mins)],
  );
  return rows;
}

/** 补充真实执行的工作流身份；调用方负责事务，禁止抢占已有归属或改写运行事实。 */
export async function attachRunsToWorkflow({ workflowId, taskIds }, deps = {}) {
  if (!workflowId || !Array.isArray(taskIds)) throw new Error('工作流身份参数缺失');
  if (!taskIds.length) return [];
  const pool = await resolvePool(deps);
  const rows = (await pool.query(`SELECT id,workflow_id FROM task_runs WHERE task_id=ANY($1::uuid[]) FOR UPDATE`, [taskIds])).rows;
  if (rows.some(r => r.workflow_id && r.workflow_id !== workflowId)) throw new Error('Run 已有不同工作流归属');
  return (await pool.query(`UPDATE task_runs SET workflow_id=$2,notion_synced_at=NULL
    WHERE task_id=ANY($1::uuid[]) AND workflow_id IS NULL RETURNING id,run_id`, [taskIds, workflowId])).rows;
}

/** 历史运行只补可证明的归属；缺失版本保持未知，禁止用当前 Workflow 重写历史。 */
export async function backfillWorkflowRunIdentity(deps = {}) {
  const pool = await resolvePool(deps);
  return (await pool.query(`UPDATE task_runs r SET workflow_id=w.id,notion_synced_at=NULL
    FROM tasks t JOIN workflows w ON w.id=${workflowIdentitySql('t.payload')}
    WHERE r.task_id=t.id AND r.workflow_id IS NULL
      AND (NOT COALESCE(r.context->'workflow_snapshot' ? 'workflow_id',false) OR
        ${workflowIdentitySql("(r.context->'workflow_snapshot')")}=w.id)
    RETURNING r.id,r.run_id,r.workflow_id`)).rows;
}
