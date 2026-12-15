import {agentRunMetrics} from './agent-sessions.js';
import {describe,expect,it} from 'vitest';
import {normalizeRunReview,buildRunReport} from './run-report.js';
import {taskRunReportBlocks} from '../projection/task-run-report.js';

const ids = {task_id:'task-1',run_id:'run-1'};
const contract = {workflow:'digest_review',activities:[{key:'digest'},{key:'check'}]};
const job = {...ids,run:{...ids,contract,definition_sha256:'a'.repeat(64),runtime_revision:'b'.repeat(64)},
  definition:{workflow_id:'wf',workflow_definition_version_id:'wf-v1',release_id:'release'}};
const issue = {activity_id:'digest',category:'skill',recovered:true,lesson:'输入缺失时按原件核实'};
const review = {...ids,goal_met:true,issues:[issue],suggestion:'补充输入缺失回归'};
const proof = {status:'completed',review,result:{workflow_result:{deliveries:[{activity_key:'digest',outputs:{raw:'private'}}]}}};
describe('主 Agent 复盘',()=>{
  it('在 Worker 和 Brain 校验同一份独立复盘',()=>{
    expect(normalizeRunReview(review,job.run)).toEqual(review);
    expect(normalizeRunReview(review,job)).toEqual(review);
    const partial={...review,goal_met:null,issues:[{...issue,activity_id:null,recovered:false}]};
    expect(normalizeRunReview(partial,job)).toEqual(partial);
  });
  it.each([{run_id:'other'},{task_id:'other'},{goal_met:'yes'},{unknown:true},
    {issues:Array(9).fill(issue)},{issues:[{...issue,activity_id:'foreign'}]},
    {issues:[{...issue,lesson:'太'.repeat(241)}]},{issues:[{...issue,category:'other'}]},
    {issues:[{...issue,extra:'private'}]},{issues:[null]},{suggestion:'长'.repeat(481)},
    {suggestion:'密码=secret'},{suggestion:'Authorization: Bearer abc'},
    {suggestion:'电话 139 1234 5678'},{suggestion:'联系 13912345678'},{suggestion:'联系方式 help@example.org'},
    {suggestion:'路径：/private/tmp/a'},{suggestion:'连接 postgres://local'},{suggestion:'详情 /Users/example/path'},
    {suggestion:'提醒\u0000删除'},{suggestion:'sk-00000000000000000000000000000000'},
  ])('无效或敏感复盘不入账 %#',changes=>{
    expect(normalizeRunReview({...review,...changes},job)).toBeNull();
  });
  it.each(['completed','failed','blocked'])('独立记录 %s，缺明细不臆测',status=>{
    const report=buildRunReport(job,{status});
    expect(report).toMatchObject({...ids,...job.definition,schema_version:1,status,review:null,cost:null,
      definition_sha256:job.run.definition_sha256,activity_keys:['digest','check'],delivered_keys:null});
    expect(JSON.stringify(taskRunReportBlocks(report))).toContain('未收到有效复盘');
  });
  it('只保留交件短名和复盘，客观状态独立于目标自评',()=>{
    const report=buildRunReport(job,{...proof,status:'blocked'});
    expect(report).toMatchObject({review,delivered_keys:['digest'],status:'blocked'});
    expect(JSON.stringify(report)).not.toContain('private');
    const blocks=taskRunReportBlocks(report);
    for(const part of ['运行报告','受阻',issue.lesson,review.suggestion,'成本未知']) expect(JSON.stringify(blocks)).toContain(part);
    expect(taskRunReportBlocks(undefined)).toEqual([]);
  });
});

it('授权前未启动任务只写已知版本和失败原因',()=>{
  const report=buildRunReport({...job,run:undefined},{status:'failed',reason_code:'source_invalid'},'digest_review');
  expect(report).toMatchObject({...ids,...job.definition,workflow_key:'digest_review',launch_state:'not_started',
    status:'failed',definition_sha256:null,runtime_revision:null,activity_keys:null,review:null,reason_code:'source_invalid'});
  expect(JSON.stringify(taskRunReportBlocks(report))).toContain('未启动');
});

describe('按结单费率估算本次实测会话',()=>{
  const rate = {input_per_million:10,cached_input_per_million:1,output_per_million:20};
  const prices = {version:'test-1',currency:'USD',models:{main:rate,sub:{...rate,output_per_million:30}}};
  const main = {activity_id:null,model:'main',tokens_in:1000,cached_tokens:900,tokens_out:10};
  const sub = {activity_id:'digest',model:'sub',tokens_in:100,cached_tokens:20,tokens_out:6};
  const sessions = [main,sub,{...sub,attempt:2}];
  const run = (rows=sessions,rateConfig=JSON.stringify(prices)) =>
    buildRunReport(job,{...proof,sessions:rows},'digest_review',{sessions:rows,rateConfig});
  it('没有交件或丢失已启动的子会话时不报价',()=>{
    const quote={sessions:[main],rateConfig:JSON.stringify(prices)};
    expect(buildRunReport(job,{status:'blocked',sessions:[main]},'digest_review',quote).cost).toBeNull();
    const partial={status:'failed',sessions:[main],result:{workflow_result:{deliveries:[]}}};
    expect(buildRunReport(job,partial,'digest_review',{...quote,events:[
      {id:'digest',source:'native_agent',action:'start'},
    ]}).cost).toBeNull();
  });
  it('重试计入，缓存只计一次，投影明确估算和版本',()=>{
    const report = run();
    expect(report.cost).toEqual({amount:0.0041,currency:'USD',rate_version:'test-1'});
    expect(JSON.stringify(taskRunReportBlocks(report))).toContain('估算成本 0.0041 USD');
    expect(JSON.stringify(taskRunReportBlocks(report))).toContain('test-1');
  });
  it.each([[],[main],[sub],[main,{...sub,model:null}],[main,{...sub,model:'other'}],
    [main,{...sub,tokens_out:null}],[main,{...sub,cached_tokens:null}],[main,{...sub,cached_tokens:101}],
  ])('会话明细不完整时不报价 %#',(...rows)=>{
    expect(run(rows).cost).toBeNull();
  });
  it.each(['','null','oops','{}',JSON.stringify({...prices,version:null}),
    JSON.stringify({...prices,currency:'???'}), JSON.stringify({...prices,models:{...prices.models,sub:{}}}),
    JSON.stringify({...prices,models:{...prices.models,sub:{...rate,output_per_million:-1}}})])(
    '费率不可信仍可结单 %#',config=>expect(run(sessions,config).cost).toBeNull());
});

it('保留中文并列术语，仍拒绝路径',()=>{
  const suggestion='核对输入/输出，单独统计主/子 Agent 的耗时';
  expect(normalizeRunReview({...review,suggestion},job)?.suggestion).toBe(suggestion);
  expect(normalizeRunReview({...review,suggestion:'参考/private/trace'},job)).toBeNull();
});

it('API 明细只采纳同任务同运行已派发的调用，过滤错绑与未启动记录',()=>{
 const call={call_id:'11111111-1111-4111-8111-111111111111',provider:'openai_agents',auth_mode:'api',
  dispatch_status:'dispatched',role:'activity',activity_key:'digest',started_at_ms:10,ended_at_ms:16,status:'completed'};
 const ledger={identity:ids,calls:[call]};
 const result={...ids,run_report:{...ids,ledger}};
 const read=()=>agentRunMetrics({result},contract,[]);
 expect(read().agent_sessions[0]).toMatchObject({activity_id:'digest',duration_ms:6,tokens_in:null});
 ledger.identity={...ids,run_id:'other'};
 expect(read()).toEqual({});
 ledger.identity=ids;
 call.dispatch_status='not_started';
 expect(read()).toEqual({});
});
