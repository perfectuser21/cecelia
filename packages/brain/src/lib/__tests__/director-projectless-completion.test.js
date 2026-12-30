import { expect, it, vi } from 'vitest';
import { currentRelease } from '../poteto-playbooks.js';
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

it.each(['shipping', 'native'])('Brain 完成入口锁定原路由并返回已绑定的运行证明 %s', async mode => {
  const base='b'.repeat(40);
  const route={id:task.payload.routing_receipt_id,task_id:task.id,superseded:false,has_v2_run:false,
    router_version:'work-router-v1',map_scope_validation_version:'active-business-node-v1',work_kind:'coding_mutation',canonical_task_type:'dev',pipeline:'headed_development',
    orchestrator:'headed-session',change_kind:'feature',repo:'cecelia',impact_contract_required:true,
    evidence:{base_sha:base,branch:'cp-projectless'}};
  const query=vi.fn(async()=>({rows:[route]}));
  vi.doMock('../director-runtime-proof.js',()=>({verifyProjectlessDirectorRuntime:async()=>({task_id:task.id})}));
  const {directorCompletion}=await import('../director-delivery.js');
  const identity={schema_version:1,task_id:task.id,actor:'owner',repo:'perfectuser21/cecelia',pr_number:7550,
    pr_url:pr.url,head_sha:pr.headRefOid};
  const full={...task,payload:{...task.payload,base_sha:base,change_kind:'feature'},result:{...task.result,ship_candidate:{...task.result.ship_candidate,...identity,branch:'cp-projectless',
    stage:'candidate',pr_state:'OPEN',merged:false}}};
  const merged={...pr,state:'MERGED',baseRefName:'main',headRefName:'cp-projectless',isCrossRepository:false};
  const patch={ship_terminal:{...identity,pr_state:'MERGED',merge_sha:pr.mergeCommit.oid,pending_criteria:[]},
    handoff:{schema_version:1,task_id:task.id,verdict:'PASS',artifacts:{pr_urls:[pr.url]}}};
  const verify=(t,p,opts)=>verifyDirectorDelivery(t,p,{...opts,changes:async()=>true});
  const native = { ...full, result: {
    actor:'owner', head_sha:pr.headRefOid, pr_url:pr.url, facts:['已核验现役输入'],
    coding_pathway_selection:{actor:'owner', playbook:'feature', source_revision:currentRelease.revision,
      intent:'交付原单', acceptance:['验证同一版本']},
    evidence:[{head_sha:pr.headRefOid, base_sha:base, verifier:'reviewer', result:'PASS',
      command:'npm test', path:pr.url+'#issuecomment-123'}],
  }};
  const result = mode === 'native'
    ? await directorCompletion(native, merged, undefined, verify, {db:{query}})
    : await directorCompletion(full, merged, patch, verify, {db:{query}});
  expect(result).toEqual({director_runtime:{task_id:task.id},...(mode === 'native' ? {} : patch)});
  expect(native.result).not.toHaveProperty('ship_candidate');
  expect(result).not.toHaveProperty('director_delivery');
  expect(query).toHaveBeenCalledTimes(3);
  expect(query.mock.calls[1][0]).toContain('FOR UPDATE OF receipt NOWAIT');
  vi.doUnmock('../director-runtime-proof.js');
});
