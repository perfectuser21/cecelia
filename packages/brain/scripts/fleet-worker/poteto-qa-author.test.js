import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import contract from './qa-author-contract.cjs';
import { authoringMutationError } from '../../src/workflow-authoring/task-guard.js';

const repo = 'perfectuser21/zenithjoy-skills';
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const criteria = ['配置读取后，默认发布状态为 ready'];
function seed() {
  const task = { id: randomUUID(), status: 'in_progress', claimed_by: 'coder', executor_kind: 'external-worker',
    task_type: 'codex_dev', payload: { registered_coding: true, base_repo:repo, repo:'zenithjoy-skills',
      base_ref:'refs/heads/main', work_kind:'coding_mutation', current_run_id:randomUUID(), base_sha:base },
    result:{ ship_candidate:{repo, pr_number:2, pr_url:`https://github.com/${repo}/pull/2`,
      task_id:null, actor:'coder', head_sha:head, pr_state:'OPEN', merged:false },
      coding_pathway_selection:{acceptance:[...criteria]} } };
  task.result.ship_candidate.task_id=task.id;
  task.result.coding_pathway_qa_failure={ code:'CODING_MERGE_INDEPENDENT_CASE_MISSING',exit_code:78,
    repo, pr:2,head,base,development_run_id:task.payload.current_run_id,run_id:randomUUID(),retry:null,
    criteria_sha256:contract.criteriaDigest(criteria) };
  return task;
}

describe('冻结候选的独立补件身份', () => {
  it('同候选只派一个补件子单；绑定原单、原开发及失败 QA、冻结判据', () => {
    const task=seed(); const first=contract.authorBinding(task);
    expect(first).toMatchObject({task_id:task.id,development_run_id:task.payload.current_run_id,
      repo,base,head,pr:2,criteria,failed_qa_run_id:task.result.coding_pathway_qa_failure.run_id});
    expect(contract.authorBinding(structuredClone(task))).toEqual(first);
    const other=seed();
    expect(contract.authorBinding(other).author_task_id).not.toBe(first.author_task_id);
  });
  it.each([
    t=>{t.result.coding_pathway_qa_failure.exit_code=79;}, t=>{t.payload.registered_coding=false;},
    t=>{t.result.ship_candidate.head_sha='c'.repeat(40);}, t=>{t.payload.base_sha='c'.repeat(40);},
    t=>{t.payload.current_run_id=randomUUID();}, t=>{t.result.ship_candidate.repo='another/product';}, t=>{t.payload.repo='another/product';},
    t=>{t.result.coding_pathway_selection.acceptance=['移动后的验收'];},
  ])('拒绝失效身份且不会新建有效验收', change => {
    const task=seed(); change(task); expect(contract.authorBinding(task)).toBeNull();
  });
});

describe('Cecelia 交互式开发的独立补件身份', () => {
  function headedSeed() {
    const task = seed();
    const repo = 'perfectuser21/cecelia';
    task.task_type = 'dev';
    task.executor_kind = 'headed-session';
    task.payload = {
      repo: 'cecelia', work_kind: 'coding_mutation', headed_manual: 'true', mode: 'headed',
      routing_receipt_id: randomUUID(), branch: 'cp-agents', base_sha: 'c'.repeat(40),
    };
    Object.assign(task.result.ship_candidate, { repo, pr_url: `https://github.com/${repo}/pull/2` });
    Object.assign(task.result.coding_pathway_qa_failure, { repo, development_run_id: null });
    return task;
  }

  it('用变基后的 PR 基线绑定补件，并保留交互式任务无开发 Worker run 的语义', () => {
    const task = headedSeed();
    const binding = contract.authorBinding(task);
    expect(binding).toMatchObject({
      task_id: task.id, repo: 'perfectuser21/cecelia', base, head, development_run_id: null,
      failed_qa_run_id: task.result.coding_pathway_qa_failure.run_id,
    });
    expect(contract.authorRunId(task, binding, 0)).toEqual(expect.any(String));
    expect(contract.authorBinding(structuredClone(task))).toEqual(binding);
    const rebased = structuredClone(task);
    rebased.result.coding_pathway_qa_failure.base = 'd'.repeat(40);
    expect(contract.authorBinding(rebased).author_task_id).not.toBe(binding.author_task_id);
  });

  it.each([
    t => { t.payload.routing_receipt_id = null; },
    t => { t.payload.current_run_id = randomUUID(); },
    t => { t.payload.repo = 'zenithjoy-workspace'; },
    t => { t.executor_kind = 'external-worker'; },
    t => { t.result.coding_pathway_qa_failure.criteria_sha256 = null; },
    t => { t.result.coding_pathway_qa_failure.development_run_id = randomUUID(); },
  ])('拒绝超出受管交互式补件身份的任务', change => {
    const task = headedSeed();
    change(task);
    expect(contract.authorBinding(task)).toBeNull();
  });
});

it('普通任务状态回写不能替独立作者结单或推进退避游标',()=>{
  expect(authoringMutationError({payload:{registered_qa_author:{}}},{status:'completed'})?.code).toBe('REGISTERED_QA_AUTHOR_OWNED');
  expect(authoringMutationError(null,{result:{qa_author_retry:{attempt:42}}})?.code).toBe('REGISTERED_QA_AUTHOR_OWNED');
});
