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
          OR p.payload->>'base_sha' IS DISTINCT FROM c.payload #>> '{registered_qa_author,base}'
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
  const payload = { registered_qa_author:binding };
  await pool.query(`INSERT INTO tasks(id, parent_task_id, project_id, title, description, task_type, status,
      priority, claimed_by, claimed_at, started_at, executor_kind, payload)
    SELECT $1, p.id, p.project_id, '独立 QA 补齐 ' || $7::text || ' #' || $8::integer || ' · ' || $1::uuid::text, $9, 'codex_test_gen',
      'in_progress', p.priority, $6, NOW(), NOW(), 'external-worker', $5::jsonb
    FROM (SELECT id, project_id, priority FROM tasks WHERE id=$2 AND status='in_progress'
          AND claimed_by=$10 AND payload=$3::jsonb AND result=$4::jsonb FOR SHARE) p
    ON CONFLICT (id) DO UPDATE SET status='in_progress',completed_at=NULL,updated_at=NOW(),
      payload=EXCLUDED.payload,
      result=tasks.result || jsonb_build_object('qa_author_retry',jsonb_build_object(
        'attempt',COALESCE((tasks.result #>> '{qa_author_retry,attempt}')::bigint,0)+1,'next_at',0))
    WHERE tasks.parent_task_id=EXCLUDED.parent_task_id AND tasks.claimed_by=EXCLUDED.claimed_by
      AND tasks.executor_kind=EXCLUDED.executor_kind AND tasks.task_type=EXCLUDED.task_type
      AND (tasks.payload->'registered_qa_author') - 'failed_qa_run_id' =
          (EXCLUDED.payload->'registered_qa_author') - 'failed_qa_run_id'
      AND ((tasks.status='cancelled' AND tasks.result ? 'qa_author_superseded')
        OR (tasks.status IN ('completed','failed') AND tasks.payload IS DISTINCT FROM EXCLUDED.payload))`,
    [binding.author_task_id, task.id, task.payload, task.result, payload, author.OWNER,
      binding.repo, binding.pr, binding.criteria.join('\n'), task.claimed_by]);
  const { rows } = await pool.query(`SELECT c.id,c.parent_task_id,c.task_type,c.status,c.claimed_by,c.executor_kind,c.payload,c.result
    FROM tasks c JOIN tasks p ON p.id=c.parent_task_id WHERE c.id=$1 AND p.id=$2 AND p.status='in_progress'
      AND p.claimed_by=$3 AND p.payload=$4::jsonb AND p.result=$5::jsonb`,
    [binding.author_task_id,task.id,task.claimed_by,task.payload,task.result]);
  return author.matchesChild(rows[0], binding) ? rows[0] : null;
}

export async function advanceRegisteredQaAuthor({pool, task, candidate, dispatch, ensure=ensureChild, now=Date.now}) {
  const binding = author.authorBinding(task);
  if (!binding) return null;
  const child = await ensure(pool, task, binding);
  if (!child || !['in_progress','completed'].includes(child.status)) return false;
  const previous = child.result?.qa_author_retry;
  const attempt = previous?.attempt ?? 0;
  if (!Number.isSafeInteger(attempt) || attempt < 0 || (previous && (!Number.isFinite(previous.next_at)
    || previous.next_at > now()))) return false;
  const authorCandidate = { ...candidate, phase:'case-author', author_task_id:binding.author_task_id,
    failed_qa_run_id:binding.failed_qa_run_id, criteria_sha256:binding.criteria_sha256, author_attempt:attempt };
  const invoke = (candidate, action) => dispatch({pool,task,candidate,action});
  const observed = await invoke(authorCandidate, 'inspect');
  if (observed.status === 'not_found' && child.status === 'in_progress') {
    await invoke(authorCandidate, 'start');
    return true;
  }
  if (observed.status !== 'exited') return false;
  const retryable = observed.exit_code === 75 || observed.exit_code === null || observed.signal != null;
  if (retryable && child.status === 'in_progress') {
    const retry = {attempt:attempt+1, next_at:now()+Math.min(300000,15000 * 2 ** Math.min(attempt,5)),
      run_id:observed.run_id,exit_code:observed.exit_code};
    await pool.query(`UPDATE tasks c SET updated_at=NOW(), result=COALESCE(c.result,'{}'::jsonb) || $3::jsonb
      FROM tasks p WHERE c.id=$1 AND c.status='in_progress' AND c.payload=$2::jsonb AND c.claimed_by=$4
        AND c.result IS NOT DISTINCT FROM $7::jsonb AND p.id=c.parent_task_id AND p.status='in_progress'
        AND p.payload=$5::jsonb AND p.result=$6::jsonb`,
      [child.id,child.payload,{qa_author_retry:retry},author.OWNER,task.payload,task.result,child.result]);
    return false;
  }
  const registered = observed.exit_code === 0 && observed.signal === null;
  if (child.status === 'in_progress') {
    const outcome = { fact:registered ? '独立作者、复核与受控用例登记完成' : '独立补件未获受控登记',
      actor:author.OWNER, evidence:{worker_receipt:observed},
      handoff:{summary:'同一冻结候选的独立验收补件',next_steps:[]} };
    const changed = await pool.query(`UPDATE tasks c SET status=$3, completed_at=NOW(), updated_at=NOW(),
      result=COALESCE(c.result,'{}'::jsonb) || $4::jsonb
      FROM tasks p WHERE c.id=$1 AND c.status='in_progress' AND c.claimed_by=$5 AND c.payload=$2::jsonb
        AND c.result IS NOT DISTINCT FROM $8::jsonb
        AND p.id=c.parent_task_id AND p.status='in_progress' AND p.payload=$6::jsonb AND p.result=$7::jsonb RETURNING c.id`,
      [child.id,child.payload,registered ? 'completed' : 'failed',outcome,author.OWNER,task.payload,task.result,child.result]);
    if (changed.rowCount !== 1) return false;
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
