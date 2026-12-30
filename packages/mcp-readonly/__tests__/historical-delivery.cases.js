import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { readPrivateResult } from '../src/director-management.js';

export function historicalCases({ enable, replies, parent, row, rpc, call, invoke, failResponse }) {
  const ref = { task_id: row.id, project_id: row.project_id };
  const director_sha = 'd'.repeat(40);
  const name = 'get_task_result';
  const prepared = () => {
    const proof = { schema_version: 'historical-delivery/v1', ...ref, proof_id: randomUUID(),
      proof_sha256: 'e'.repeat(64), prepared_at: new Date(Date.now()-60000).toISOString(),
      repo: 'perfectuser21/cecelia', pr_number: 42, pr_url: 'https://github.com/perfectuser21/cecelia/pull/42',
      original_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40), merge_sha: 'c'.repeat(40),
      paths: Array.from({length:7}, (_,i)=>'packages/brain/src/file-'+i+'.js'), pending_criteria: [] };
    return { ...row, area_id: parent.area_id, status: 'blocked', executor_kind: 'external-worker',
      blocked_reason: 'managed_coding_worker_exited', payload: {director_request:true, director_request_id:randomUUID()},
      managed_coding_exit: {state:'verified_exited', candidate_registered:false, exit_code:1, signal:null},
      result: {coding_pathway_selection:{actor:'private'}}, historical_delivery: proof };
  };
  function capture(sha=director_sha) {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN','');
    enable(false,sha);
    const events=[];
    const original=process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout,'write').mockImplementation((chunk,...rest)=>{
      if(!String(chunk).startsWith('director.delivery '))return original(chunk,...rest);
      events.push(JSON.parse(String(chunk).slice('director.delivery '.length)));
      return true;
    });
    return events;
  }
  async function deny(task, extra={}) {
    replies(parent,task);
    const {body}=await rpc(call(name,{...ref,...extra})).expect(200);
    expect(body.result.isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain('private');
  }
  it('历史投递只在正式读取响应结束时记一次，完成后只读原回执和 PASS',async()=>{
    const events=capture(), source=prepared(), proof=source.historical_delivery;
    replies(parent,source);
    const answer=await invoke(name,ref);
    expect(fetch.mock.calls[1][0]).toContain('/tasks/'+row.id+'?director_project='+row.project_id);
    expect(answer.result.historical_delivery).toEqual(proof);
    expect(answer.result.ship_candidate).toBeUndefined();
    expect(answer.task.diagnostic).toBeUndefined();
    expect(answer.result.handoff).toBeUndefined();
    const {proof_id,proof_sha256,pr_number,head_sha,merge_sha}=proof;
    expect(answer.delivery).toEqual({mode:'historical_delivery',proof_id,proof_sha256,pr_number,head_sha,merge_sha,director_sha});
    expect(answer.receipt_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(events).toEqual([{...ref,...answer.delivery,receipt_id:answer.receipt_id,delivered_at:expect.any(String)}]);
    expect(Date.parse(events[0].delivered_at)).toBeGreaterThan(Date.parse(proof.prepared_at));
    const completed={...proof,receipt:events[0]};
    const done={...source,status:'completed',blocked_reason:null,managed_coding_exit:undefined,pr_url:proof.pr_url,
      pr_status:'merged',historical_delivery:completed,result:{historical_delivery:completed,handoff:{task_id:row.id,verdict:'PASS'}}};
    replies(parent,done);
    const read=await invoke(name,ref);
    expect(read.result).toEqual({...done.result,missing:[]});
    expect(read.receipt_id).toBeUndefined();
    expect(read.delivery).toBeUndefined();
    for(const patch of [{handoff:{task_id:row.id,verdict:'FAIL'}},{handoff:{task_id:randomUUID(),verdict:'PASS'}},
      {historical_delivery:proof},{historical_delivery:undefined}])await deny({...done,result:{...done.result,...patch}});
    const forged={...completed,receipt:{...events[0],proof_sha256:'f'.repeat(64)}};
    await deny({...done,historical_delivery:forged,result:{...done.result,historical_delivery:forged}});
    expect(events).toHaveLength(1);
  });
  it('自报、错单、缺证、候选冲突、自动化和机器验收均不得触发历史交付',async()=>{
    const events=capture(), source=prepared(), proof=source.historical_delivery;
    await deny({...source,historical_delivery:undefined,result:{historical_delivery:proof}});
    for(const patch of [{status:'in_progress'}, {blocked_reason:'other'}, {managed_coding_exit:null},
      {director_merge:{}}, {result:{ship_candidate:{}}}, {result:{ship_terminal:{}}}, {result:{director_delivery:{}}},
      {payload:{...source.payload,director_read_policy:'other'}}])await deny({...source,...patch});
    for(const patch of [{task_id:randomUUID()},{project_id:randomUUID()},{paths:Array(7).fill('a')},
      {proof_sha256:'invalid'},{pending_criteria:['private']},{pr_number:43},{receipt:{}}])
      await deny({...source,historical_delivery:{...proof,...patch}});
    const {pr_number,head_sha,merge_sha}=proof;
    await deny(source,{automation:{pr_number,head_sha,merge_sha,director_sha}});
    replies(parent,{...source,status:'in_progress',director_merge:{pr_number,head_sha,merge_sha}});
    await expect(readPrivateResult({request:{name,arguments:ref},completion:{}},process.env)).rejects.toThrow();
    expect(events).toEqual([]);
  });
  it('已准备且读取成功但 HTTP 响应失败时不输出历史投递日志',async()=>{
    const events=capture();
    failResponse();
    replies(parent,prepared());
    const {body}=await rpc(call(name,ref)).expect(502);
    expect(JSON.parse(body.result.content[0].text).delivery.mode).toBe('historical_delivery');
    expect(events).toEqual([]);
  });
  it('无真实部署版本不得生成历史回执',async()=>{
    const events=capture('not-a-revision');
    await deny(prepared());
    expect(events).toEqual([]);
  });
}
