import { describe, expect, it, vi } from 'vitest';
import { loadRunInsights, summarizeRunInsights } from './run-insights.js';

const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const scope = { tenantId: 'tenant-a', workflowId: uuid(900) };
const before = { ended_at: '2026-10-01T00:00:00.111222Z', run_id: uuid(25) };
const row = (n, extra={}) => ({
  run_id: uuid(n), workflow_definition_version_id: uuid(1), status: 'success',
  duration_ms: 100, ended_at: before.ended_at, ...extra,
});
const session = {
  activity_id: 'inspect', attempt: 1, model: 'sol', tokens_in: 500, tokens_out: 20,
  cached_tokens: 400, duration_ms: 100, outcome: 'delivered', status: 'completed',
};

describe('底座运行窗口', () => {
  it('无可信范围、无效游标和越界批量不发查询', async () => {
    const db = {query: vi.fn()};
    for (const options of [{tenantId: ' '}, {workflowId: 'broken'}, {throughRunId: 'bad'},
      {machineId: ''},{machineId:'another/scope'},{before: {}}, {before: {...before, ended_at:'2026-02-30T00:00:00.111222Z'}},
      {limit: 101}, {limit: -1}, {limit: 1.5}]) {
      expect(await loadRunInsights(db, {...scope,...options})).toBeNull();
    }
    expect(db.query).not.toHaveBeenCalled();
  });

  it('用可信范围和同域锚点选终态，按微秒及运行号稳定分页', async () => {
    const query = vi.fn().mockResolvedValueOnce({rows:[row(24),row(23),row(22)]}).mockResolvedValue({rows:[]});
    const first = await loadRunInsights({query},{...scope,before,throughRunId:uuid(27),machineId:'studio',limit:2});
    expect(first).toMatchObject({sample_size:2,workflow_id:scope.workflowId,through_run_id:uuid(27)});
    expect(first.next_before).toEqual({...before,run_id:uuid(23)});
    const [sql,args] = query.mock.calls[0];
    expect(args).toEqual(['tenant-a',uuid(900),uuid(27),before.ended_at,uuid(25),3,'studio']);
    expect(sql).toContain('t.tenant_id = $1');
    expect(sql).toContain('b.workflow_id = $2');
    expect(sql).toContain("rls.environment = 'production'");
    expect(sql).toContain("split_part(rls.target,'/',1) = $7");
    expect(sql).toContain("t.payload->>'source' IS DISTINCT FROM 'foundation_run_review'");
    expect(sql).toContain('FROM scoped WHERE run_id = $3');
    expect(sql).toContain('ORDER BY ended_at DESC, run_id DESC');
    const missing = await loadRunInsights({query},{...scope,throughRunId:uuid(999)});
    expect(missing).toMatchObject({sample_size:0,success_rate:null,next_before:null,regression:null});
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('按真实版本分组，对比最近两版，区分受阻和失败，缺失不当零', () => {
    const rows = Array.from({length:100},(_,i)=>row(i+1,i<50
      ? {status:i<10?'failed':'success',duration_ms:200,report:{schema_version:1,status:i<5?'blocked':i<10?'failed':'completed'}}
      : {workflow_definition_version_id:uuid(2)}));
    const result = summarizeRunInsights(rows);
    expect(result).toMatchObject({
      sample_size:100,completed:90,failed:5,blocked:5,success_rate:0.9,
      coverage:{report_runs:50,review_runs:0,session_runs:0,cost_runs:0},
      costs:[],regression:{success_rate_delta:-0.2,p50_ms_delta:100},
    });
    expect(result.versions.map(v => v.success_rate)).toEqual([0.8,1]);
    expect(result.recommendations).toContain('compare_version_regression');
  });

  it('保留主子实测用量、重试及恢复计数，不再累加缓存，不输出自由文本', () => {
    const report = {schema_version:1,status:'completed',review:{goal_met:true,suggestion:'private',issues:[
      {activity_id:'inspect',category:'skill',recovered:true,lesson:'private'},
      {activity_id:'private text',category:'private',recovered:false},
    ]}};
    const sessions = [{...session,activity_id:null,model:'terra',outcome:'completed'},
      {...session,status:'aborted',outcome:'unknown',tokens_in:null,cached_tokens:null},{...session,attempt:2}];
    const result = summarizeRunInsights([row(4,{report,sessions}),row(3,{duration_ms:null})]);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(result.coverage).toMatchObject({review_runs:1,session_runs:1,token_sessions:2,sessions:3});
    expect(result.activities).toMatchObject([{activity_id:'inspect',attempts:2,retries:1,delivered:1}]);
    expect(result.models.find(m=>m.model==='sol')).toMatchObject({tokens_in:500,tokens_out:40,cached_tokens:400});
    expect(result.issues).toContainEqual({activity_id:'inspect',category:'skill',count:1,recovered:1});
    expect(result.recommendations).not.toContain('review_skill');
    expect(result.p50_ms).toBe(100);
  });

  it('按费率版本和币种分别累计，未计价的执行保留未知', () => {
    const cost = (n,currency,rate_version,amount) => row(n,{report:{schema_version:1,cost:{currency,rate_version,amount}}});
    const summary = summarizeRunInsights([cost(1,'USD','v1',0.1),cost(2,'USD','v1',0.2),
      cost(3,'USD','v2',0.5),cost(4,'CNY','v1',0.45),row(5),cost(6,'CNY','bad text',10)]);
    expect(summary.coverage.cost_runs).toBe(4);
    expect(summary.costs).toEqual([
      {currency:'USD',rate_version:'v1',amount:0.3,runs:2},
      {currency:'USD',rate_version:'v2',amount:0.5,runs:1},
      {currency:'CNY',rate_version:'v1',amount:0.45,runs:1},
    ]);
  });

  it('旧记录可用终态，格式损坏的复盘、会话或异常字段不会暴露到提示词', () => {
    const summary = summarizeRunInsights([row(7,{status:'failed',legacy_status:'needs_review',
      report:{schema_version:2,review:{goal_met:true}},sessions:[null,{activity_id:'private text',model:'private text'}]})]);
    expect(summary).toMatchObject({blocked:1,failed:0,coverage:{report_runs:0,review_runs:0},regression:null});
    expect(JSON.stringify(summary)).not.toContain('private');
  });
});

it('原单复核按冻结版本分流，未恢复活动按序号每单只计一次',()=>{
  const issue={activity_id:'inspect',category:'skill',recovered:false,lesson:'私有说明'};
  const report={schema_version:1,activity_keys:['inspect'],review:{goal_met:true,issues:[issue,issue]}};
  const {versions,recommendations}=summarizeRunInsights([
    row(1,{report}),row(2,{report:{...report,review:{goal_met:true,issues:[{...issue,recovered:true}]}}}),
    row(3,{workflow_definition_version_id:uuid(2),status:'failed',legacy_keys:['cleanup','inspect']}),
    row(4,{workflow_definition_version_id:uuid(2),status:'failed',report:{...report,delivered_keys:['cleanup']}}),
  ]);
  expect(recommendations).toContain('review_skill');
  expect(versions.map(v=>v.followup)).toEqual([
    {uncertain:1,trace:0,cleanup:0,effects:0,unresolved:1,missing_review:0,goal_unmet:0,activities:{1:1},open_by_activity:{1:{skill:1}}},
    {uncertain:0,trace:0,cleanup:1,effects:1,unresolved:1,missing_review:1,goal_unmet:0,activities:{1:1},open_by_activity:{1:{skill:1}}},
  ]);
});
