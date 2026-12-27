import { expect, it, vi } from 'vitest';
import { verifyDirectorDelivery } from '../director-delivery.js';

const task = { id:'507868e0-5757-4330-9b48-50fdede319a5', project_id:null, area_id:null,
  status:'in_progress', task_type:'dev', executor_kind:'headed-session', claimed_by:'owner',
  payload:{headed_manual:'true',orchestrator:'headed-session',work_kind:'coding_mutation',repo:'cecelia',
    branch:'cp-projectless',routing_receipt_id:'31e4b46a-d673-4dc6-a535-28e90bb92be6'},
  result:{coding_pathway_selection:{actor:'owner'},ship_candidate:{task_id:'507868e0-5757-4330-9b48-50fdede319a5',
    actor:'owner',repo:'perfectuser21/cecelia',pr_number:7550,head_sha:'a'.repeat(40),pr_url:'https://github.com/perfectuser21/cecelia/pull/7550'}} };
const pr={url:task.result.ship_candidate.pr_url,headRefOid:'a'.repeat(40),mergeCommit:{oid:'b'.repeat(40)}};

it('无项目有头研发单用独立运行时凭证验收，不伪造 Director 已读', async () => {
  const standalone=vi.fn(async () => ({director_runtime:{task_id:task.id}}));
  const result=await verifyDirectorDelivery(task,pr,{changes:async()=>true,standalone});
  expect(result).toEqual({director_runtime:{task_id:task.id}});
  expect(result).not.toHaveProperty('director_delivery');
  expect(standalone).toHaveBeenCalledOnce();
});

it.each([
  {project_id:'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1'}, {task_type:'codex_dev'},
  {executor_kind:'external-worker'}, {claimed_by:'other'}, {status:'blocked'},
  {payload:{...task.payload,director_request:true}}, {payload:{...task.payload,director_read_policy:'human'}},
])('不可将项目或非本人有头任务转为无项目证明 %j', async patch => {
  const standalone=vi.fn(async()=>({director_runtime:{}}));
  await expect(verifyDirectorDelivery({...task,...patch},pr,{changes:async()=>true,standalone,observe:async()=>({version:'b'.repeat(40),events:[]})})).rejects.toThrow();
  expect(standalone).not.toHaveBeenCalled();
});
