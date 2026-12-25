import { describe, it, expect, vi } from 'vitest';
import { createReaders } from './executors.js';

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12,'0');
const workflow_id = id(1);
const scope = {workflowId:workflow_id,versionId:id(2),runId:'live:test'};
const reader = name => ({key:name,reader:name,action:'read'});

function responses(...batches) {
  const pool = {query:vi.fn()};
  for (const rows of batches) pool.query.mockResolvedValueOnce({rows});
  return {...createReaders(pool,scope),query:pool.query};
}

describe('固定只读执行器',()=>{
  it('终点按原始目标独立读回，拒绝替换目标和交件漂移',async()=>{
    const record = {workflow_id,key:'example',activity_count:3,active:true};
    const a = reader('workflow');
    const {execute,verify,query} = responses([record],
      [{id:workflow_id,key:record.key,status:'active',activity_count:3}],[record],[{...record,activity_count:4}],[]);
    const target = {workflow_id};
    const before = await verify(a,'before',target);
    expect(before.status).toBe('PASS');
    const {output,ref} = await execute(a,target);
    expect(output).toEqual(record);
    target.workflow_id = id(3);
    const wrong = await verify(a,'end',{...output,...target});
    expect(wrong.status).toBe('FAIL');
    expect(query.mock.calls.at(-1)[1]).toEqual([workflow_id]);
    expect((await verify(a,'end',output)).status).toBe('FAIL');
    expect((await verify(a,'end',output)).status).toBe('UNKNOWN');
    expect(new Set([ref,before.ref,wrong.ref]).size).toBe(3);
    await expect(execute(a,target)).rejects.toThrow('重复');
  });

  it('独立验真可复用于活动，缺证或错误的目标无法通过',async()=>{
    const record = {activity_id:id(3),key:'build',active:true};
    const a = reader('verification');
    const {execute,verify} = responses([record],[record],[record],[{id:id(3),activity_key:'build',status:'active'}],[]);
    expect((await verify(a,'before',{...record,key:'other'})).status).toBe('FAIL');
    expect((await verify(a,'before',record)).status).toBe('PASS');
    const {output} = await execute(a,record);
    expect(output).toEqual({activity_id:id(3),verified:true});
    expect((await verify(a,'end',output)).status).toBe('PASS');
    expect((await verify(a,'end',output)).status).toBe('UNKNOWN');
  });

  it('验真时明确内容不符返回异常，不作为缺证',async()=>{
    const activity = reader('verification');
    const record = {workflow_id,key:'example',active:true,activity_count:1};
    const {execute,verify} = responses([record],[record],[{id:workflow_id,key:'drift',status:'active',activity_count:1}]);
    expect((await execute(activity,{...record,activity_count:2})).anomaly).toBe(true);
    const second = {...activity,key:'second'};
    const {output} = await execute(second,record);
    expect((await verify(second,'end',output)).status).toBe('FAIL');
  });

  it('动态执行器、写入、付费、越权范围均不调用目录',async()=>{
    const {execute,verify,query} = responses();
    for (const action of ['write','cost']) {
      const activity = {...reader('activity'),action};
      expect((await verify(activity,action,{})).status).toBe('FAIL');
      await expect(execute(activity,{})).rejects.toThrow();
    }
    await expect(execute(reader('constructor'),{workflow_id})).rejects.toThrow();
    await expect(execute(reader('workflow'),{workflow_id,tenant_id:'foreign'})).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
});

describe('复盘只供人审',()=>{
  const team = '8d760098-abb7-43d5-ae95-dad7936e657f';
  const target = {workflow_id,through_run_id:id(12)};
  const issue = {activity_id:'inspect',category:'skill',recovered:false};
  function row(n,issues) {
    const identity = {run_id:id(n),task_id:id(n+20),workflow_definition_version_id:id(2),release_id:id(3)};
    return {...identity,status:'success',sessions:null,duration_ms:100,
      report:{...identity,schema_version:1,workflow_id,review:{run_id:id(n),task_id:identity.task_id,issues,suggestion:'保密'}}};
  }
  const history = [row(12,[issue]),row(11,[]),row(10,[issue,issue])];

  it('在同一窗口按运行去重，比较逐次告警和重复告警，输出不含自由文本',async()=>{
    const {execute,verify,query} = responses(history,history,history,history,history,history);
    for (const [name,expected] of [
      ['reflect',{recommendations:['check_coverage','review_skill']}],
      ['correct',{repeated_issues:['["inspect","skill"]']}],
      ['eval',{baseline_alerts:2,candidate_alerts:1}],
    ]) {
      const a = reader(name);
      const {output} = await execute(a,target);
      expect(output).toEqual({...target,sample_size:3,human_review_required:true,applied:false,...expected});
      expect((await verify(a,'end',output)).status).toBe('PASS');
      expect(query.mock.calls.at(-2)[1]).toEqual([team,workflow_id,id(12),null,null,11,null]);
      expect(query.mock.calls.at(-1)[1]).toEqual([workflow_id,id(12),10,team]);
    }
  });

  it.each([{tenant_id:'default'},{tenantId:id(9)},{limit:100}])('复盘拒绝覆盖服务端范围 %j',async override=>{
    const {execute,verify,query} = responses();
    const args = {...target,...override};
    await expect(execute(reader('reflect'),args)).rejects.toThrow();
    await expect(verify(reader('reflect'),'before',args)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  it('分页多取的第十一条缺证不影响最近十条的复盘和独立复核',async()=>{
    const rows = Array.from({length:10},(_,i)=>row(12-i,[issue]));
    const {execute,verify} = responses([...rows,{run_id:id(2),report:null}],rows);
    const a = reader('eval');
    const {output} = await execute(a,target);
    expect(output).toMatchObject({sample_size:10,baseline_alerts:10,candidate_alerts:9});
    expect((await verify(a,'end',output)).status).toBe('PASS');
  });

  it('关键复盘先核实锚点，拒绝同名错单证据',async()=>{
    const record = {workflow_id,key:'example',active:true,activity_count:1};
    const {verify} = responses([record],[],[record],[{...history[0],report:history[2].report}]);
    expect((await verify(reader('reflect'),'before',target)).status).toBe('UNKNOWN');
    expect((await verify(reader('reflect'),'before',target)).status).toBe('FAIL');
  });

  it.each(['task_id','review.task_id','workflow_definition_version_id','release_id','schema_version'])(
    '执行和终点复核均拒绝报告错绑 %s',async field=>{
      const altered = structuredClone(history);
      const {report} = altered[1];
      if (field === 'review.task_id') report.review.task_id = id(90);
      else report[field] = field === 'schema_version' ? 2 : id(90);
      const {execute,verify} = responses(altered,history,altered);
      expect((await execute(reader('reflect'),target)).anomaly).toBe(true);
      const activity = reader('eval');
      const {output} = await execute(activity,target);
      expect((await verify(activity,'end',output)).status).toBe('FAIL');
    });

  it('同号同结论的原始样本变更也必须拒绝，缺报告不生成建议',async()=>{
    const altered = structuredClone(history);
    altered[1].report.review.suggestion = '变更后的建议';
    const {execute,verify} = responses(history,altered,[{...history[0],report:null}]);
    const activity = reader('correct');
    const {output} = await execute(activity,target);
    expect((await verify(activity,'end',output)).status).toBe('FAIL');
    expect(await execute(reader('reflect'),target)).toBeNull();
  });

  it('样本换单即使结论一样也不通过，缺复盘不得推断为零',async()=>{
    const {execute,verify} = responses(history,[history[0],row(9,[]),history[2]],
      [history[0],{run_id:id(11)}],[]);
    const a = reader('eval');
    const {output} = await execute(a,target);
    expect((await verify(a,'end',output)).status).toBe('FAIL');
    expect(await execute(reader('correct'),target)).toBeNull();
    expect(await execute(reader('reflect'),target)).toBeNull();
  });
});
