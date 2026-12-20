import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createRoutedTask} from '../work-routing-store.js';
import {prepareAuthorRoute} from './registered-qa-author-route.js';
import {buildHandoff} from '../handoff.js';
import {afterTerminalTransition} from './task-terminal.js';
import author from '../../scripts/fleet-worker/qa-author-contract.cjs';
import { recordCodingQaFailure } from './coding-qa-failure.js';

// 读取服务器保存的原单身份。关闭时保留旧绑定和替换它的事实。
export async function retireSupersededQaAuthors(pool, parentId=null) {
  await pool.query(`WITH stale AS (
    SELECT c.id, c.payload, p.result #>> '{ship_candidate,head_sha}' AS head,
      p.payload->>'current_run_id' AS development, p.status AS parent_status
    FROM tasks c JOIN tasks p ON p.id=c.parent_task_id
    WHERE c.task_type='codex_test_gen' AND c.executor_kind='external-worker' AND c.claimed_by=$1
      AND c.status='in_progress' AND c.payload #>> '{registered_qa_author,author_task_id}'=c.id::text
      AND c.payload #>> '{registered_qa_author,task_id}'=p.id::text AND ($2::uuid IS NULL OR p.id=$2)
      AND (p.status IN ('completed','completed_no_pr','failed','cancelled','canceled','archived')
        OR (p.status='in_progress' AND (
          p.payload->>'current_run_id' IS DISTINCT FROM c.payload #>> '{registered_qa_author,development_run_id}'
          OR (CASE WHEN c.payload #>> '{registered_qa_author,development_run_id}' IS NULL
                THEN COALESCE(p.result #>> '{coding_pathway_qa_failure,base}', c.payload #>> '{registered_qa_author,base}')
                ELSE p.payload->>'base_sha' END) IS DISTINCT FROM c.payload #>> '{registered_qa_author,base}'
          OR p.result #>> '{ship_candidate,repo}' IS DISTINCT FROM c.payload #>> '{registered_qa_author,repo}'
          OR p.result #>> '{ship_candidate,pr_number}' IS DISTINCT FROM c.payload #>> '{registered_qa_author,pr}'
          OR p.result #>> '{ship_candidate,head_sha}' IS DISTINCT FROM c.payload #>> '{registered_qa_author,head}'
          OR p.result #>> '{ship_candidate,pr_state}' IS DISTINCT FROM 'OPEN'
          OR p.result #> '{coding_pathway_selection,acceptance}' IS DISTINCT FROM c.payload #> '{registered_qa_author,criteria}')))
    FOR SHARE OF p)
    UPDATE tasks c SET status='cancelled',completed_at=NOW(),updated_at=NOW(),
      title='独立 QA 补齐 ' || (c.payload #>> '{registered_qa_author,repo}') || ' #' ||
        (c.payload #>> '{registered_qa_author,pr}') || ' · ' || c.id::text,
      result=COALESCE(c.result,'{}'::jsonb) || jsonb_build_object('fact','原单冻结候选被替换或已结束',
        'actor',$1::text,'qa_author_superseded',jsonb_build_object('head',stale.head,
          'development_run_id',stale.development,'parent_status',stale.parent_status,'observed_at',NOW()))
    FROM stale WHERE c.id=stale.id AND c.payload=stale.payload AND c.status='in_progress'`,[author.OWNER,parentId]);
}

async function ensureChild(pool, task, binding) {
  await retireSupersededQaAuthors(pool,task.id);
  const db = typeof pool.connect==='function' && !pool.connection ? await pool.connect() : pool;
  try {
    await db.query('BEGIN');
    const approved=await prepareAuthorRoute(db,task);
    if (!approved) {
      await db.query('ROLLBACK');
      return null;
    }
    const routed=await createRoutedTask(db,approved.request,[],approved.options);
    if (routed.task_id!==binding.author_task_id || !routed.routing_receipt_id) throw Error('registered_qa_author_receipt_mismatch');
    if (!routed.deduplicated) {
      await db.query(`UPDATE tasks SET claimed_by=$2,claimed_at=NOW(),started_at=NOW()
        WHERE id=$1 AND claimed_by IS NULL AND status='in_progress'`,[routed.task_id,author.OWNER]);
    } else {
      // A fresh missing-case notification can have a new run ID for the same
      // candidate. Its uniqueness slot must not grant a second review of a rejected draft.
      const {rows:[prior]}=await db.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[routed.task_id]);
      // 旧启动同步会把运行中的外部任务误退队。只恢复仍由原执行者领取的同次运行。
      if (prior?.status==='queued' && prior.payload?.watchdog_retry_count===0
        && prior.payload.routing_receipt_id===routed.routing_receipt_id && author.matchesChild(prior,binding)) {
        await db.query(`UPDATE tasks SET status='in_progress',updated_at=NOW(),
            result=jsonb_build_object('qa_author_inspect_only_attempt',0)
          WHERE id=$1 AND parent_task_id=$2 AND status='queued' AND claimed_by=$3
            AND claimed_at IS NOT NULL AND started_at IS NOT NULL AND completed_at IS NULL
            AND result IS NULL AND payload=$4::jsonb`,
        [prior.id,task.id,author.OWNER,prior.payload]);
      }
      const previous=prior?.result?.evidence?.worker_receipt;
      if (previous && (previous.author_feedback
        || (previous.exit_code===88 && previous.author_outcome?.category==='rejected'))
        && prior.payload.routing_receipt_id===routed.routing_receipt_id
        && author.matchesChild(prior,prior.payload.registered_qa_author)
        && prior.payload.registered_qa_author.failed_qa_run_id!==binding.failed_qa_run_id
        && isDeepStrictEqual({...prior.payload.registered_qa_author,failed_qa_run_id:binding.failed_qa_run_id},binding)) {
        await db.query('COMMIT');
        return null;
      }
      await db.query(`UPDATE tasks SET status='in_progress',completed_at=NULL,updated_at=NOW(),
        payload=jsonb_set(payload,'{registered_qa_author}',$2::jsonb),
        result=result || jsonb_build_object('qa_author_retry',jsonb_build_object(
          'attempt',COALESCE((result #>> '{qa_author_retry,attempt}')::bigint,0)+1,'next_at',0))
        WHERE id=$1 AND parent_task_id=$3 AND claimed_by=$4 AND executor_kind='external-worker' AND task_type='codex_test_gen'
          AND (payload->'registered_qa_author') - 'failed_qa_run_id' = $2::jsonb - 'failed_qa_run_id'
          AND ((status='cancelled' AND result ? 'qa_author_superseded') OR
            (status IN ('completed','failed') AND payload->'registered_qa_author' IS DISTINCT FROM $2::jsonb))`,
        [routed.task_id,binding,task.id,author.OWNER]);
    }
    const {rows:[child]}=await db.query('SELECT * FROM tasks WHERE id=$1',[routed.task_id]);
    if (!author.matchesChild(child,binding) || child.payload.routing_receipt_id!==routed.routing_receipt_id) {
      throw Error('registered_qa_author_receipt_mismatch');
    }
    await db.query('COMMIT');
    return child;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { if (db!==pool) db.release(); }

}

function matchesAuthorRun(task,binding,attempt,receipt) {
  const {criteria:_criteria,...identity}=binding;
  const pin={...identity,phase:'case-author',run_id:author.authorRunId(task,binding,attempt)};
  return pin.run_id && Object.entries(pin).every(([key,value])=>receipt[key]===value) ? pin : null;
}

function feedbackFor(task, binding, attempt, receipt) {
  if (!receipt?.author_feedback) return null;
  const pin=matchesAuthorRun(task,binding,attempt,receipt);
  const criterionByHash=new Map(binding.criteria.map(c=>[createHash('sha256').update(c).digest('hex'),c]));
  if (!pin
    || !author.feedbackMatchesState(pin,receipt.author_feedback,receipt.status,receipt.exit_code)
    || !receipt.author_feedback.every(row=>criterionByHash.has(row.criterion_sha256))) return null;
  return {task_id:task.id,author_task_id:binding.author_task_id,run_id:pin.run_id,head:pin.head,
    feedback:receipt.author_feedback.map(row=>({...row,criterion:criterionByHash.get(row.criterion_sha256)}))};
}

async function readBoundChild(pool,task,binding) {
  const {rows:[child]}=await pool.query(`SELECT c.* FROM tasks c JOIN tasks p ON p.id=c.parent_task_id
    JOIN work_routing_receipts r ON r.task_id=c.id AND r.id::text=c.payload->>'routing_receipt_id'
    WHERE c.id=$1 AND p.id=$2 AND p.status='in_progress' AND p.payload=$3::jsonb AND p.result=$4::jsonb
      AND r.source='child' AND r.source_id=$5 AND r.evidence->>'owner'=$6
      AND p.claimed_by=$7 AND p.executor_kind=$8 AND p.task_type=$9
      AND NOT EXISTS (SELECT 1 FROM work_routing_receipts next WHERE next.supersedes_receipt_id=r.id)`,
    [binding.author_task_id,task.id,task.payload,task.result,'poteto-qa-case-author:'+binding.author_task_id,author.OWNER,
      task.claimed_by,task.executor_kind,task.task_type]);
  return child;
}

// 只向等待本次补件的合并门报告已终止的失败。保留原有受保护回执和成功验签路径。
export async function readAuthorRejection(pool,task,base,failedRun) {
  const binding=author.authorBinding(task);
  if (!binding || binding.base!==base || binding.failed_qa_run_id!==failedRun) return null;
  const child=await readBoundChild(pool,task,binding);
  if (!author.matchesChild(child,binding) || child.status!=='failed' || child.result?.actor!==author.OWNER) return null;
  const receipt=child.result.evidence?.worker_receipt;
  if (receipt?.status!=='exited' || receipt.signal!==null || ![83,84,85,86,87,88,90,92].includes(receipt.exit_code)
    || !author.validAuthorOutcome(receipt.exit_code,receipt.signal,receipt.author_outcome)) return null;
  const attempt=child.result.qa_author_retry?.attempt ?? 0;
  if (receipt.schema_version!=='fleet-coding-qa-inspect/v1' || !matchesAuthorRun(task,binding,attempt,receipt)) return null;
  const {stage,category}=receipt.author_outcome;
  const rejection={run_id:failedRun,stage};
  return category==='rejected' ? rejection : {...rejection,category};
}

// Return the protected child's observations through its original task. Recheck both
// snapshots together in the receipt join so a candidate change cannot publish stale feedback.
export async function readRegisteredQaAuthorFeedback(pool, id) {
  const {rows:[task]}=await pool.query('SELECT * FROM tasks WHERE id=$1',[id]);
  const binding=author.authorBinding(task);
  if (!binding) return null;
  const child=await readBoundChild(pool,task,binding);
  if (!child || !isDeepStrictEqual({...child.payload?.registered_qa_author,failed_qa_run_id:binding.failed_qa_run_id},binding)) return null;
  const recorded=child.payload.registered_qa_author;
  if (!author.matchesChild(child,recorded)) return null;
  const taskAtFailure={...task,result:{...task.result,coding_pathway_qa_failure:{
    ...task.result.coding_pathway_qa_failure,run_id:recorded.failed_qa_run_id}}};
  return feedbackFor(taskAtFailure,recorded,child.result?.qa_author_retry?.attempt ?? 0,child.result?.evidence?.worker_receipt);
}

const MAX_AUTHOR_RETRIES = 2;

// A deployment can diagnose an old terminal receipt once. The new Worker must re-attest
// the same run after the normal parent/route checks. Old or incompatible Workers cannot opt in.
function legacyFailure(child, task, binding, attempt) {
  if (child.status !== 'failed' || child.result?.qa_author_legacy_recheck
    || child.result?.actor !== author.OWNER || attempt >= MAX_AUTHOR_RETRIES) return null;
  const receipt = child.result.evidence?.worker_receipt;
  const expected = {
    schema_version:'fleet-coding-qa-inspect/v1', phase:'case-author', status:'exited', exit_code:1, signal:null,
    run_id:author.authorRunId(task,binding,attempt), task_id:binding.task_id, author_task_id:binding.author_task_id,
    failed_qa_run_id:binding.failed_qa_run_id, development_run_id:binding.development_run_id, repo:binding.repo,
    pr:binding.pr, base:binding.base, head:binding.head, criteria_sha256:binding.criteria_sha256,
  };
  if (!receipt || receipt.author_outcome != null || !receipt.machine_id
    || !Object.entries(expected).every(([key,value]) => receipt[key] === value)) return null;
  return {...expected,machine_id:receipt.machine_id};
}

// 仅首轮要求修订、随后复核响应无效的失败可以重新评审。明确拒绝和第二轮意见均为终态。
function invalidReview(child, task, binding, attempt) {
  const result = child.result;
  if (child.status !== 'failed' || result?.actor !== author.OWNER || attempt >= MAX_AUTHOR_RETRIES
    || Object.hasOwn(result, 'qa_author_review_recovery') || !author.matchesChild(child, binding)
    || result.handoff?.verdict !== 'FAIL' || result.handoff.task_id !== child.id) return null;
  const receipt = result.evidence?.worker_receipt;
  if (receipt?.schema_version !== 'fleet-coding-qa-inspect/v1' || !receipt.machine_id
    || receipt.status !== 'exited' || receipt.exit_code !== 87 || receipt.signal !== null
    || !author.validAuthorOutcome(87, null, receipt.author_outcome)) return null;
  const rows = feedbackFor(task, binding, attempt, receipt)?.feedback;
  return rows?.length === 1 && rows[0].kind === 'repairable' ? receipt : null;
}

function recheckInvalidReview(pool, child, task, receipt, observed, attempt) {
  // dispatch 已验证本次请求的随机数和签名，除随机数外必须与原回执逐字段相同。
  if (!isDeepStrictEqual({...observed, request_nonce:receipt.request_nonce}, receipt)) return false;
  return reopenAuthor(pool, child, task, {
    qa_author_review_recovery:{worker_receipt:receipt, handoff:child.result.handoff, fact:child.result.fact, attempt},
    qa_author_retry:{attempt:attempt+1, next_at:0, run_id:receipt.run_id, exit_code:receipt.exit_code},
  });
}

async function recheckLegacyFailure(pool, child, task, expected, observed, attempt) {
  if (!Object.entries(expected).every(([key,value]) => observed[key] === value)
    || observed.author_outcome?.stage !== 'launcher' || observed.author_outcome.category !== 'unclassified'
    || !author.validAuthorOutcome(observed.exit_code, observed.signal, observed.author_outcome)) return false;
  const patch = {
    qa_author_retry:{attempt:attempt+1,next_at:0,run_id:observed.run_id,exit_code:observed.exit_code},
    qa_author_legacy_recheck:{run_id:observed.run_id,author_outcome:observed.author_outcome},
  };
  return reopenAuthor(pool, child, task, patch);
}

async function reopenAuthor(pool, child, task, patch) {
  await pool.query(`UPDATE tasks c SET status='in_progress',completed_at=NULL,updated_at=NOW(),
    result=c.result || $3::jsonb FROM tasks p
    WHERE c.id=$1 AND c.status='failed' AND c.payload=$2::jsonb AND c.claimed_by=$4
      AND c.task_type='codex_test_gen' AND c.executor_kind='external-worker'
      AND c.result=$7::jsonb AND p.id=c.parent_task_id AND p.status='in_progress'
      AND p.id=$8 AND p.claimed_by=$9
      AND p.payload=$5::jsonb AND p.result=$6::jsonb`,
    [child.id,child.payload,patch,author.OWNER,task.payload,task.result,child.result,task.id,task.claimed_by]);
  return false;
}

export async function advanceRegisteredQaAuthor({pool, task, candidate, dispatch, retryAuthorityDigest, ensure=ensureChild, now=Date.now}) {
  const binding = author.authorBinding(task);
  if (!binding) return null;
  if (!['repo','pr','base','head'].every(key=>candidate?.[key]===binding[key])
    || candidate.url!==task.result.ship_candidate.pr_url) return false;
  const failure = task.result.coding_pathway_qa_failure;
  if (candidate.authority_digest !== undefined || failure.authority_digest !== retryAuthorityDigest) return false;
  const child = await ensure(pool, task, binding);
  if (!child || !['in_progress','completed','failed'].includes(child.status)) return false;
  const previous = child.result?.qa_author_retry;
  const attempt = previous?.attempt ?? 0;
  if (!Number.isSafeInteger(attempt) || attempt < 0 || (previous && (!Number.isFinite(previous.next_at)
    || previous.next_at > now()))) return false;
  const previousFailure = legacyFailure(child, task, binding, attempt);
  const reviewFailure = invalidReview(child, task, binding, attempt);
  if (child.status === 'failed' && !previousFailure && !reviewFailure) return false;
  const authorCandidate = { ...candidate, phase:'case-author', author_task_id:binding.author_task_id,
    failed_qa_run_id:binding.failed_qa_run_id, criteria_sha256:binding.criteria_sha256, author_attempt:attempt };
  const invoke = (candidate, action) => dispatch({pool,task,candidate,action});
  const observed = await invoke(authorCandidate, 'inspect');
  if (reviewFailure) return recheckInvalidReview(pool,child,task,reviewFailure,observed,attempt);
  if (previousFailure) return recheckLegacyFailure(pool,child,task,previousFailure,observed,attempt);
  if (observed.status === 'not_found' && child.status === 'in_progress') {
    // 重启前已被领取的运行没有确认退出，不能根据查无记录推断尚未启动。
    if (child.result?.qa_author_inspect_only_attempt===attempt) return false;
    await invoke(authorCandidate, 'start');
    return true;
  }
  const prior=child.result?.evidence?.worker_receipt;
  const priorFeedback=feedbackFor(task,binding,attempt,prior);
  const feedback=feedbackFor(task,binding,attempt,observed);
  if (observed.author_feedback!==undefined && !feedback) return false;
  if (priorFeedback && (!feedback || !isDeepStrictEqual(prior.author_feedback,
    observed.author_feedback.slice(0,prior.author_feedback.length)))) return false;
  if (observed.status==='running' && feedback && !isDeepStrictEqual(observed.author_feedback,prior?.author_feedback)) {
    await pool.query(`UPDATE tasks c SET updated_at=NOW(),result=COALESCE(c.result,'{}'::jsonb) || $3::jsonb
      FROM tasks p WHERE c.id=$1 AND c.status='in_progress' AND c.payload=$2::jsonb AND c.claimed_by=$4
        AND c.result IS NOT DISTINCT FROM $7::jsonb AND p.id=c.parent_task_id AND p.status='in_progress'
        AND p.payload=$5::jsonb AND p.result=$6::jsonb`,
      [child.id,child.payload,{evidence:{worker_receipt:observed}},author.OWNER,task.payload,task.result,child.result]);
  }
  if (observed.status !== 'exited') return false;
  const outcome = observed.author_outcome;
  const retryable = outcome ? author.retryableAuthorOutcome(outcome)
    : observed.exit_code === 75 || observed.exit_code === null || observed.signal != null;
  if (retryable && !feedback && attempt < MAX_AUTHOR_RETRIES && child.status === 'in_progress') {
    const retry = {attempt:attempt+1, next_at:now()+Math.min(300000,15000 * 2 ** Math.min(attempt,5)),
      run_id:observed.run_id,exit_code:observed.exit_code,...(outcome && {author_outcome:outcome})};
    await pool.query(`UPDATE tasks c SET updated_at=NOW(), result=COALESCE(c.result,'{}'::jsonb) || $3::jsonb
      FROM tasks p WHERE c.id=$1 AND c.status='in_progress' AND c.payload=$2::jsonb AND c.claimed_by=$4
        AND c.result IS NOT DISTINCT FROM $7::jsonb AND p.id=c.parent_task_id AND p.status='in_progress'
        AND p.payload=$5::jsonb AND p.result=$6::jsonb`,
      [child.id,child.payload,{qa_author_retry:retry},author.OWNER,task.payload,task.result,child.result]);
    return false;
  }
  const registered = observed.exit_code === 0 && observed.signal === null;
  if (registered && retryAuthorityDigest && !matchesAuthorRun(task,binding,attempt,observed)) return false;
  if (child.status === 'in_progress') {
    const fact=registered ? '独立作者、复核与受控用例登记完成' : '独立补件未获受控登记';
    const outcome = { fact,
      actor:author.OWNER, evidence:{worker_receipt:observed},
      handoff:buildHandoff({task_id:child.id,title:child.title,verdict:registered ? 'PASS' : 'FAIL',
        done:registered ? [fact] : [],not_done:registered ? [] : [fact],next_steps:[]}) };
    const changed = await pool.query(`UPDATE tasks c SET status=$3, completed_at=NOW(), updated_at=NOW(),
      result=COALESCE(c.result,'{}'::jsonb) || $4::jsonb
      FROM tasks p WHERE c.id=$1 AND c.status='in_progress' AND c.claimed_by=$5 AND c.payload=$2::jsonb
        AND c.result IS NOT DISTINCT FROM $8::jsonb
        AND p.id=c.parent_task_id AND p.status='in_progress' AND p.payload=$6::jsonb AND p.result=$7::jsonb RETURNING c.id`,
      [child.id,child.payload,registered ? 'completed' : 'failed',outcome,author.OWNER,task.payload,task.result,child.result]);
    if (changed.rowCount !== 1) return false;
    await afterTerminalTransition(pool,child.id,registered ? 'completed' : 'failed');
  }
  if (!registered) return false;
  const retry = (BigInt(failure.retry ?? 0) + 1n).toString();
  if (retry.length > 20) return false;
  const retryCandidate = { ...candidate, retry };
  if (retryAuthorityDigest) {
    // F1 也可能来自候选的实际影响范围。必须重新读取现役来源，禁止静默改用新来源。
    const { readF1AuthorityForTask } = await import('../f1-authority-source/source.js');
    const authority = await readF1AuthorityForTask(pool, { ...task, canonical_f1_required: true });
    if (authority?.digest !== retryAuthorityDigest) return false;
    retryCandidate.authority_digest = retryAuthorityDigest;
  }
  const proof = await invoke(retryCandidate, 'inspect');
  if (proof.status === 'not_found') {
    await invoke(retryCandidate, 'start');
    return true;
  }
  if (proof.status === 'exited') await recordCodingQaFailure(pool,task,retryCandidate,proof);
  return false;
}
