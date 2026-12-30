import { createHash } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { assertInvocationAuthority, runInvocationActivities } from './runtime.js';
import { createInvocationActivityExecutor } from './activity-worker.js';
import { buildLastRunResult } from '../lib/callback-utils.js';
import { definitionDigest } from '../workflow-authoring/contracts.js';
import { assertSkillEnvelope, INVOCATION_RUNNER_POLICY, SKILL_INVOCATION_PROTOCOL } from '../orchestrator/skill-activity-adapter.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const schema = {type:'object',properties:{ref:{type:'string'}},required:['ref'],additionalProperties:false};
const acceptance = ['记录同一原单', '逐项读回实际结果'];
const input = {ref:'ledger:source'};
const outputs = {ref:'ledger:delivery'};
const evidence = ['ledger:fact'];
const revision = 'a'.repeat(40);
const implementation = {kind:'skill',repo:'perfectuser21/zenithjoy-skills',revision,version:'1.0.0',path:'inspect/SKILL.md'};

function snapshot() {
  const skill_content = '---\nname: inspect\nversion: 1.0.0\n---\n执行技能全文';
  const content = '---\nname: run-verify\nversion: 1.0.0\n---\n独立核实原件';
  // 活动名与核验技能同名，不能依赖活动名区分角色。
  const activity = {key:'run-verify',implementation,skill_content,skill_sha256:hash(skill_content),skill_name:'inspect',skill_version:'1.0.0',
    activity_contract:{acceptance,mutation_intent:'none',input_schema:schema,output_schema:schema,validation:{kind:'independent'},
      implementation:{...implementation,revision:'contract'}},
    input_schema:schema,output_schema:schema,input_mapping:{ref:'$input.ref'}};
  const body = {protocol:SKILL_INVOCATION_PROTOCOL,tenant_id:'tenant',target:{kind:'activity',id:'activity',definition_version_id:'version'},
    input,input_sha256:definitionDigest(input),activities:[activity],output_schema:schema,output_mapping:{ref:'$activity.run-verify.ref'},
    verifier:{content,sha256:hash(content),implementation:{...implementation,path:'run-verify/SKILL.md'}},runner_policy:INVOCATION_RUNNER_POLICY};
  return {...body,envelope_sha256:definitionDigest(body)};
}

function released(kind='workflow'){
  const envelope=snapshot();
  const id='2bb88224-28b6-4d78-892f-49b138f895df';
  envelope.mode='released';
  envelope.release_id=id;
  envelope.target.kind=kind;
  const component=(impl,sha)=>({kind:'skill',repo:impl.repo,path:impl.path,revision:impl.revision,digest:'sha256:'+sha});
  const components=[component(implementation,envelope.activities[0].skill_sha256),
    component(envelope.verifier.implementation,envelope.verifier.sha256)];
  const version={id:envelope.target.definition_version_id,[kind+'_id']:envelope.target.id};
  const release={id,environment:'isolated',target:'fixture',payload:{verification:{status:'verified'},components,
    [kind==='workflow'?'workflows':'activities']:[version]}};
  const observation={release_id:id,collector:'测试',evidence_ref:'ledger:observed',
    payload:{environment:release.environment,target:release.target,components:structuredClone(components)}};
  const db={query:async(sql,args)=>{
    if(sql.includes('FROM release_versions')&&args?.[0]===id&&!sql.includes('LIMIT 100'))return {rows:[release]};
    if(sql.includes('FROM release_observations'))return {rows:[observation]};
    throw Error('派发只允许读取原发布及观测');
  }};
  const dispatch=()=>{
    delete envelope.envelope_sha256;
    envelope.envelope_sha256=definitionDigest(envelope);
    assertSkillEnvelope(envelope);
    return assertInvocationAuthority(db,{envelope,target:envelope.target,tenant_id:envelope.tenant_id},
      {probeRuntime:async()=>({ready:true})});
  };
  return {dispatch,envelope,observation};
}

it.each(['workflow','activity'])('正式 %s 在派发前按原发布拒绝替换核验正文和两个自述摘要',async kind=>{
  const {dispatch,envelope}=released(kind);
  await dispatch();
  envelope.verifier.content+='\n这段正文从未发布';
  envelope.verifier.sha256=hash(envelope.verifier.content);
  await expect(dispatch()).rejects.toMatchObject({status:409});
});

it.each([
  ['执行技能原件',e=>{const a=e.activities[0];a.skill_content+='\n新内容';a.skill_sha256=hash(a.skill_content);}],
  ['目标版本',e=>e.target.definition_version_id='other'],
  ['目标身份',e=>e.target.id='other'],
  ['固定提交',e=>{e.verifier.implementation.revision=e.activities[0].implementation.revision='b'.repeat(40);}],
])('正式独验在派发前对照组件和定义，拒绝修改%s',async(_,change)=>{
  const {dispatch,envelope}=released();
  change(envelope);
  await expect(dispatch()).rejects.toMatchObject({status:409});
});

it('正式独验组件吻合仍须原部署观测通过',async()=>{
  const {dispatch,observation}=released();
  observation.payload.target='other';
  await expect(dispatch()).rejects.toMatchObject({status:409});
});

// 只替换数据库和远端运输。走真实 Runner、子任务预留、提示词模板和两份终态读回。
function fixture({editExecution,editReview,editReadback,editEnvelope,sameRun=false}={}) {
  const envelope = snapshot();
  if (editEnvelope) {
    delete envelope.envelope_sha256;
    editEnvelope(envelope);
    envelope.envelope_sha256 = definitionDigest(envelope);
  }
  const {tenant_id,target,input_sha256} = envelope;
  const task = {id:'parent',payload:{invocation:{request_key:'request',tenant_id,target,input_sha256,envelope}}};
  const children = new Map(), runs = new Map(), sources = new Map(), submits = [], events = [];
  const client = {release(){},query:async()=>({rows:[]})};
  const db = {connect:async()=>client,query:async(sql,args)=>{
    if (sql.includes('FROM tasks')) return {rows:[children.get(args[0])]};
    if (sql.includes('FROM task_runs')) return {rows:[runs.get(args[0])]};
    if (sql.includes('INSERT INTO task_events')) events.push(JSON.parse(args[1]));
    return {rows:[]};
  }};
  let next = 0;
  const executeSkill = createInvocationActivityExecutor(db,{
    task,runId:'parent-run',id:()=>sameRun?'same-run':'run-'+(++next),pollMs:1,
    createTask:async(_,request)=>{
      const key = request.source_id;
      if (sources.has(key)) return {...sources.get(key),deduplicated:true};
      const id = 'child-'+(children.size+1);
      const row = structuredClone({id,...request.task});
      children.set(id,row);
      sources.set(key,{task_id:id,task:row});
      return sources.get(key);
    },
    start:async({taskId,runId,source,context})=>{
      runs.set(taskId,{task_id:taskId,run_id:runId,status:'running',context:structuredClone({...context,source})});
      return {id:'started'};
    },
    submitActivity:async child=>{
      submits.push(child);
      const row = children.get(child.task_id), run = runs.get(child.task_id);
      const lines = child.prompt.split('\n\n');
      const request = JSON.parse(lines.at(-1));
      let response;
      if (request.identity.role==='validator') {
        response = JSON.parse(lines.at(-2));
        Object.assign(response.review,{verdict:'pass',overreach:'无',missing:[],agrees_with_claim:true,external_cause:null,
          assertions:acceptance.map(claim=>({claim,result:'pass',basis:'ledger:fact 中的原单与结果一致'}))});
        editReview?.(response,request);
      } else {
        response = {protocol:'skill-activity-result-v1',...request.identity,outputs,evidence,side_effects:[],
          verdict:'pass',process_notes:'执行过程不得转交核验者'};
        editExecution?.(response);
      }
      Object.assign(run,{status:'success',ended_at:'now'});
      row.status='completed';
      row.payload.last_run_result={run_id:child.run_id,result_summary:JSON.stringify(response)};
      editReadback?.(row,run,request);
      return {ok:true};
    },
  });
  return {submits,events,runs,children,sources,envelope,invoke:options=>runInvocationActivities(db,task,'parent-run',{executeSkill,...options})};
}

it('默认仅传 executeSkill 时用独立任务逐条读回，重复请求只读原账，核验不执行活动',async()=>{
  const f = fixture();
  const result = await f.invoke();
  expect(result.receipt?.outputs).toEqual(outputs);
  expect((await f.invoke()).receipt).toEqual(result.receipt);
  expect(f.submits).toHaveLength(2);
  expect(f.runs.size).toBe(2);
  const [exec,review] = f.submits;
  expect(review.task_id).not.toBe(exec.task_id);
  expect(review.run_id).not.toBe(exec.run_id);
  expect(review.prompt).toContain('独立核实原件');
  expect(review.prompt).not.toMatch(/执行过程不得转交核验者|执行技能全文/);
  expect(review.timeout_ms).toBeLessThanOrEqual(300000);
  const request = JSON.parse(review.prompt.split('\n\n').at(-1));
  expect(request).toMatchObject({input,outputs,evidence,side_effects:[],skill:'inspect@1.0.0',contract:{acceptance}});
  expect(request.identity).toMatchObject({role:'validator',task_id:'parent',run_id:'parent-run',tenant_id:'tenant',attempt:1,
    execution_task_id:exec.task_id,execution_run_id:exec.run_id,review_task_id:review.task_id,review_run_id:review.run_id,
    envelope_sha256:f.envelope.envelope_sha256,slot_input_sha256:definitionDigest(input),outputs_sha256:definitionDigest(outputs),
    skill_sha256:f.envelope.verifier.sha256,executed_skill_sha256:f.envelope.activities[0].skill_sha256});
  const check = result.runtime.activities[0].validator_verdict;
  expect(check.verdict).toBe('pass');
  expect(check.evidence).toHaveLength(acceptance.length);
  expect(JSON.stringify(check)).toContain(review.run_id);
});

it.each([
  ['串父单',r=>r.identity.task_id='other'],
  ['错租户',r=>r.identity.tenant_id='other'],
  ['错输入',r=>r.identity.slot_input_sha256='other'],
  ['错输出',r=>r.identity.outputs_sha256='other'],
  ['错证据',r=>r.identity.evidence_sha256='other'],
  ['错核验原件',r=>r.identity.skill_sha256='other'],
  ['自核验',r=>r.identity.review_run_id=r.identity.execution_run_id],
  ['错执行运行',r=>r.review.run_id='other'],
  ['缺证',r=>r.review.missing=['缺读回']],
  ['空依据',r=>r.review.assertions[0].basis=' '],
  ['虚构证据引用',r=>r.review.assertions[0].basis='ledger:other 已通过'],
  ['同前缀错证据',r=>r.review.assertions[0].basis='ledger:fact-previous 已通过'],
  ['只有指针',r=>r.review.assertions[0].basis='ledger:fact'],
  ['正文报错',r=>r.error='unable_to_verify'],
  ['核验未停止',r=>r.execution_stopped=false],
  ['核验有副作用',r=>r.side_effects=['write']],
  ['内层核验影响不明',r=>r.review.external_effect='unknown'],
  ['内层核验有副作用',r=>r.review.side_effects=['write']],
  ['内层核验报错',r=>r.review.error='evidence_missing'],
  ['内层核验未停止',r=>r.review.execution_stopped=false],
  ['漏验',r=>r.review.assertions.pop()],
  ['重复断言',r=>r.review.assertions[1]=r.review.assertions[0]],
  ['断言未知',r=>r.review.assertions[0].result='unknown'],
  ['断言相互矛盾',r=>r.review.assertions[0].conflict=true],
  ['有越界',r=>r.review.overreach='发送了消息'],
  ['非核验回执',r=>r.protocol='skill-activity-result-v1'],
])('%s 不能借用总评 pass', async(_,editReview)=>{
  const f=fixture({editReview});
  const result=await f.invoke();
  expect(f.submits).toHaveLength(2);
  expect(result.receipt).toBeNull();
  expect(result.runtime.status).toBe('needs_review');
});

it.each([
  ['空指针',r=>r.evidence=[' ']],
  ['缺少执行证据',r=>delete r.evidence],
  ['模板未填写',r=>r.evidence=['本次实际原件引用']],
  ['未声明副作用',r=>delete r.side_effects],
  ['已越权',r=>r.side_effects=['write']],
  ['外部影响不明',r=>r.external_effect='unknown'],
  ['业务未停止',r=>r.execution_stopped=false],
  ['执行报错',r=>r.error='execution_failed'],
])('%s 时执行者自评无效，不派核验',async(_,editExecution)=>{
  const f=fixture({editExecution});
  expect((await f.invoke()).receipt).toBeNull();
  expect(f.submits).toHaveLength(1);
});

it('核验子任务与执行子任务的 run 不得复用',async()=>{
  const f=fixture({sameRun:true});
  expect((await f.invoke()).receipt).toBeNull();
  expect(f.submits).toHaveLength(1);
});

it('没有独立核验声明的旧合同继续待审，不自动增加研究子任务',async()=>{
  const f=fixture({editEnvelope:e=>{delete e.verifier;delete e.activities[0].activity_contract.validation;}});
  expect((await f.invoke()).receipt).toBeNull();
  expect(f.submits).toHaveLength(1);
});

it.each([
  ['串父任务',row=>row.parent_task_id='other'],
  ['错回调',row=>row.payload.last_run_result.run_id='other'],
  ['核验已换运行',row=>row.payload.current_run_id='replacement'],
  ['核验失败配旧结果',row=>row.payload.last_run_result.status='failed'],
  ['核验失败回调',row=>row.payload.last_run_result.status='AI Failed'],
  ['核验超时回调',row=>row.payload.last_run_result.status='timeout'],
  ['核验配额耗尽',row=>row.payload.last_run_result.status='AI Quota Exhausted'],
  ['子任务绑错执行',row=>row.payload.invocation_activity.execution_task_id='other'],
  ['运行账错角色',(_,run)=>run.context.source='skill-invocation-activity'],
  ['运行账错子单',(_,run)=>run.context.invocation_activity.execution_run_id='other'],
  ['运行账错请求',(_,run)=>run.context.request_key='other'],
  ['核验进程失败',(_,run)=>run.status='failed'],
])('核验双读回拒绝%s',async(_,change)=>{
  const f=fixture({editReadback:(row,run,r)=>{if(r.identity.role==='validator')change(row,run);}});
  expect((await f.invoke()).receipt).toBeNull();
  expect(f.submits).toHaveLength(2);
});

it.each(['AI Done','success'])('使用正式 %s 回调，终态当前运行字段清空或缺失仍能读回',async status=>{
  const f=fixture({editReadback:({payload},_,request)=>{
    const {run_id,result_summary}=payload.last_run_result;
    payload.last_run_result=buildLastRunResult({run_id,status,result:{result:result_summary}});
    if(request.identity.role==='validator')payload.current_run_id=null;
    else delete payload.current_run_id;
  }});
  expect((await f.invoke()).receipt?.outputs).toEqual(outputs);
  expect(f.submits).toHaveLength(2);
});

it.each(['current_run_id','status'])('执行子任务 %s 冲突应在核验派发前阻断',async field=>{
  const f=fixture({editReadback:({payload},_,request)=>{
    if(request.identity.role==='validator')return;
    if(field==='status')payload.last_run_result.status='failed';
    else payload.current_run_id='replacement';
  }});
  expect((await f.invoke()).receipt).toBeNull();
  expect(f.submits).toHaveLength(1);
});

it.each([
  '/path/feedback.json中的结果与输出一致',
  '已检查/path/feedback.json，目标符合',
  '/path/feedback.json-old 未引用，本次只核对 /path/feedback.json 完整交件',
])('完整引用在中文正文或近似指针之后仍可识别 %s',async basis=>{
  const f=fixture({
    editExecution:r=>r.evidence=['/path/feedback.json'],
    editReview:r=>r.review.assertions.forEach(a=>a.basis=basis),
  });
  expect((await f.invoke()).receipt?.outputs).toEqual(outputs);
});

it('正式执行器已绑定独立角色，显式 validator 不能替换它',async()=>{
  const validator=vi.fn(async()=>({verdict:'pass',evidence:['外部替代核验']}));
  const f=fixture({editReview:r=>r.review.verdict='fail'});
  expect((await f.invoke({validator})).receipt).toBeNull();
  expect(f.submits).toHaveLength(2);
  expect(validator).not.toHaveBeenCalled();
});

it('没有正式执行器的隔离调用仍可显式提供 validator',async()=>{
  const validator=vi.fn(async()=>({verdict:'pass',evidence:['隔离断言']}));
  const executeSkill=async request=>({protocol:'skill-activity-result-v1',...request.identity,outputs,evidence,side_effects:[]});
  const f=fixture();
  expect((await f.invoke({executeSkill,validator})).receipt?.outputs).toEqual(outputs);
  expect(validator).toHaveBeenCalledOnce();
  expect(f.submits).toHaveLength(0);
});

it('核验提交后取消不能借用已写的回调',async()=>{
  const controller=new AbortController();
  const f=fixture({editReview:()=>controller.abort()});
  expect((await f.invoke({signal:controller.signal})).receipt).toBeNull();
  expect(f.submits).toHaveLength(2);
});

it('核验派发不确定时耗尽原活动预算，不重发也不签收',async()=>{
  const now=Date.now();
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try{
    const f=fixture({editReview:()=>{clock.mockReturnValue(now+301000);throw Error('连接中断');}});
    expect((await f.invoke()).receipt).toBeNull();
    expect(f.submits).toHaveLength(2);
  }finally{clock.mockRestore();}
});

it('相同尝试的执行回执被替换后，不能重发核验或借用旧的通过记录',async()=>{
  const f=fixture();
  expect((await f.invoke()).receipt?.outputs).toEqual(outputs);
  const prior=f.children.get(f.submits[0].task_id).payload.last_run_result;
  prior.result_summary=JSON.stringify({...JSON.parse(prior.result_summary),outputs:{ref:'ledger:replaced'}});
  expect((await f.invoke()).receipt).toBeNull();
  expect(f.submits).toHaveLength(2);
});

it('默认租户的管理调用不能拿其他机器的隔离发布替代正式安装',async()=>{
  const {dispatch,envelope}=released();
  envelope.tenant_id='default';
  await expect(dispatch()).rejects.toThrow(/发布/);
});
