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

async function recheckLegacyFailure(pool, child, task, expected, observed, attempt) {
  if (!Object.entries(expected).every(([key,value]) => observed[key] === value)
    || observed.author_outcome?.stage !== 'launcher' || observed.author_outcome.category !== 'unclassified'
    || !author.validAuthorOutcome(observed.exit_code, observed.signal, observed.author_outcome)) return false;
  const patch = {
    qa_author_retry:{attempt:attempt+1,next_at:0,run_id:observed.run_id,exit_code:observed.exit_code},
    qa_author_legacy_recheck:{run_id:observed.run_id,author_outcome:observed.author_outcome},
  };
  await pool.query(`UPDATE tasks c SET status='in_progress',completed_at=NULL,updated_at=NOW(),
    result=c.result || $3::jsonb FROM tasks p
    WHERE c.id=$1 AND c.status='failed' AND c.payload=$2::jsonb AND c.claimed_by=$4
      AND c.result=$7::jsonb AND p.id=c.parent_task_id AND p.status='in_progress'
      AND p.payload=$5::jsonb AND p.result=$6::jsonb`,
    [child.id,child.payload,patch,author.OWNER,task.payload,task.result,child.result]);
  return false;
}

export async function advanceRegisteredQaAuthor({pool, task, candidate, dispatch, ensure=ensureChild, now=Date.now}) {
  const binding = author.authorBinding(task);
  if (!binding) return null;
  if (!['repo','pr','base','head'].every(key=>candidate?.[key]===binding[key])
    || candidate.url!==task.result.ship_candidate.pr_url) return false;
  const child = await ensure(pool, task, binding);
  if (!child || !['in_progress','completed','failed'].includes(child.status)) return false;
  const previous = child.result?.qa_author_retry;
  const attempt = previous?.attempt ?? 0;
  if (!Number.isSafeInteger(attempt) || attempt < 0 || (previous && (!Number.isFinite(previous.next_at)
    || previous.next_at > now()))) return false;
  const previousFailure = legacyFailure(child, task, binding, attempt);
  if (child.status === 'failed' && !previousFailure) return false;
  const authorCandidate = { ...candidate, phase:'case-author', author_task_id:binding.author_task_id,
    failed_qa_run_id:binding.failed_qa_run_id, criteria_sha256:binding.criteria_sha256, author_attempt:attempt };
  const invoke = (candidate, action) => dispatch({pool,task,candidate,action});
  const observed = await invoke(authorCandidate, 'inspect');
  if (previousFailure) return recheckLegacyFailure(pool,child,task,previousFailure,observed,attempt);
  if (observed.status === 'not_found' && child.status === 'in_progress') {
    await invoke(authorCandidate, 'start');
    return true;
  }
  if (observed.status !== 'exited') return false;
  const outcome = observed.author_outcome;
  const retryable = outcome ? author.retryableAuthorOutcome(outcome)
    : observed.exit_code === 75 || observed.exit_code === null || observed.signal != null;
  if (retryable && attempt < MAX_AUTHOR_RETRIES && child.status === 'in_progress') {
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
  const retry = (BigInt(task.result.coding_pathway_qa_failure.retry ?? 0) + 1n).toString();
  if (retry.length > 20) return false;
  const retryCandidate = { ...candidate, retry };
  const proof = await invoke(retryCandidate, 'inspect');
  if (proof.status === 'not_found') {
    await invoke(retryCandidate, 'start');
    return true;
  }
  if (proof.status === 'exited') await recordCodingQaFailure(pool,task,retryCandidate,proof);
  return false;
}
