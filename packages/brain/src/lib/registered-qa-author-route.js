import author from '../../scripts/fleet-worker/qa-author-contract.cjs';
import { assertRegisteredCodingRoute } from '../execution-directory/registered-coding-repository.js';
import { assertHeadedQaRoute } from './dispatch-receipt-authority.js';

const permits = new WeakMap();
const prefix = 'poteto-qa-case-author:';

export async function prepareAuthorRoute(db, observed) {
  const {rows:[parent]} = await db.query(`SELECT * FROM tasks WHERE id=$1 AND status='in_progress'
    AND claimed_by=$2 AND payload=$3::jsonb AND result=$4::jsonb FOR UPDATE`,
    [observed.id,observed.claimed_by,observed.payload,observed.result]);
  const binding = author.authorBinding(parent);
  if (!binding) return null;
  const route = binding.development_run_id === null
    ? await assertHeadedQaRoute(db, parent)
    : await assertRegisteredCodingRoute(db, parent, binding.repo);
  const request = {source:'child',source_id:prefix+binding.author_task_id,mutation_intent:'read_only',
    requested_task_type:'codex_test_gen', title:`独立 QA 补齐 ${binding.repo} #${binding.pr} · ${binding.author_task_id}`,
    description:binding.criteria.join('\n'),map_scope_hint:route.map_scope,
    task:{status:'in_progress',executor_kind:'external-worker',priority:parent.priority,project_id:parent.project_id,
      parent_task_id:parent.id,payload:{registered_qa_author:binding}}};
  const evidence = {source:'child',owner:author.OWNER,parent_task_id:parent.id,parent_routing_receipt_id:route.id,
    author_task_id:binding.author_task_id,development_run_id:binding.development_run_id,repo:binding.repo,pr:binding.pr,
    base:binding.base,head:binding.head,criteria_sha256:binding.criteria_sha256};
  const permit={};
  permits.set(permit,{db,request,repo:route.repo,evidence});
  return {request, options:{transaction:'existing',qaAuthorPermit:permit}};
}

export function authorizedAuthorRoute(request,options,db) {
  const reserved=String(request.source_id ?? '').startsWith(prefix) || [request.metadata,request.task?.payload]
    .some(payload=>payload && Object.hasOwn(payload,'registered_qa_author'));
  if (!reserved) return null;
  const approved=permits.get(options.qaAuthorPermit);
  if (!approved || request !== approved.request || (db && approved.db !== db)) throw Error('registered_qa_author_authority_required');
  return approved;
}
