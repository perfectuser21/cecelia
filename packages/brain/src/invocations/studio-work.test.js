import {createHash,randomUUID} from 'node:crypto';
import {it,expect} from 'vitest';
import {definitionDigest} from '../workflow-authoring/contracts.js';
import {nativeAgentOperation} from '../lib/native-agent-protocol.js';
import {buildLastRunResult} from '../lib/callback-utils.js';
import {INVOCATION_RUNNER_POLICY,SKILL_INVOCATION_PROTOCOL} from '../orchestrator/skill-activity-adapter.js';
import {createInvocationActivityExecutor} from './activity-worker.js';
import {runInvocationActivities} from './runtime.js';
import {submitStudioActivity} from './studio.js';
import {studioSubmitter} from './studio-dispatch.js';
import {studioWorkResult} from './studio-work.js';

const hash=text=>createHash('sha256').update(text).digest('hex');
const revision='a'.repeat(40);
const outputs={ref:'ledger:delivery'};
const acceptance=['读回原件的身份','核对本次交付'];
const work=()=>({protocol:'studio-activity-work-v1',outputs,evidence:['ledger:fact'],side_effects:[]});
const report=()=>({protocol:'studio-review-work-v1',verdict:'pass',overreach:'无',missing:[],agrees_with_claim:true,external_cause:null,
  assertions:acceptance.map((_,i)=>({index:i+1,result:'pass',basis:'ledger:fact 实际读回本次原件第'+(i+1)+'项'}))});

function snapshot(criteria=acceptance){
  const schema={type:'object',properties:{ref:{type:'string'}},required:['ref'],additionalProperties:false};
  const input={ref:'ledger:input'};
  const skill=name=>{
    const content='---\nname: '+name+'\nversion: 1.0.0\n---\n核对原件';
    const implementation={repo:'perfectuser21/zenithjoy-skills',path:name+'/SKILL.md',version:'1.0.0',kind:'skill',revision};
    return {implementation,content,sha256:hash(content)};
  };
  const a=skill('activity-authoring');
  const slot={key:'draft',implementation:a.implementation,skill_content:a.content,skill_sha256:a.sha256,
    skill_name:'activity-authoring',skill_version:'1.0.0',input_schema:schema,output_schema:schema,input_mapping:{ref:'$input.ref'},
    activity_contract:{acceptance:criteria,input_schema:schema,output_schema:schema,validation:{kind:'independent'},mutation_intent:'none'}};
  const body={protocol:SKILL_INVOCATION_PROTOCOL,mode:'released',tenant_id:'default',release_id:randomUUID(),verifier:skill('run-verify'),
    runner_policy:INVOCATION_RUNNER_POLICY,target:{kind:'activity',id:randomUUID(),definition_version_id:randomUUID()},
    input,input_sha256:definitionDigest(input),output_schema:schema,output_mapping:{ref:'$activity.draft.ref'},activities:[slot]};
  return {...body,envelope_sha256:definitionDigest(body)};
}

// 仅隔离数据库、HTTP 与原生进程。复用 Runner、请求生成、原生回执检查及原文读回。
function fixture({change=()=>{},editProof=()=>{},legacy=false,copyDrift=false,criteria}={}){
  const envelope=snapshot(criteria);
  const task={id:randomUUID(),payload:{invocation:{envelope,request_key:'studio-proof',tenant_id:'default',target:envelope.target,input_sha256:envelope.input_sha256}}};
  const runId=randomUUID();
  const children=new Map(),runs=new Map(),proofs=new Map(),requests=[],texts=[],callbacks=[],reserved=new Map();
  const client={release(){},query:async()=>({rows:[]})};
  const db={connect:async()=>client,query:async(sql,args)=>{
    if(sql.includes("INSERT INTO task_events")&&sql.includes("'invocation_native_receipt'")){
      const proof=JSON.parse(args[1]);editProof(proof,proofs.size===1);proofs.set(args[0],proof);
    }
    if(sql.includes('FROM task_events current_receipt'))return {rows:[{payload:proofs.get(args[0])}]};
    if(sql.includes('FROM tasks'))return {rows:[children.get(args[0])]};
    if(sql.includes('FROM task_runs'))return {rows:[runs.get(args[0])]};
    return {rows:[]};
  }};
  const host={machine_id:'us-mac-m4',bundle_sha256:hash('fixture')};
  const submit=(child,snapshot,context)=>submitStudioActivity(child,snapshot,{...context,env:{},resolveHost:async()=>host,
    transport:async(_,op)=>{
      const {protocol,model,revision,skills,thinking,timeout_ms,deadline_ms,skill_ids}=op;
      if(op.action==='management_ready')return {protocol,model,revision,skills,bundle_sha256:host.bundle_sha256,ready:true};
      if(op.action!=='start')throw Error('意料之外的重试');
      requests.push(op);
      const {review,request}=context;
      let response=review?report():work();
      // 旧模板要求照抄摘要，复现真实核验回执把 64 位抄成 86 位。错误原文不能改写。
      if(legacy||(copyDrift&&op.prompt.includes('"protocol":"skill-activity-'))){
        if(review){
          response=JSON.parse(child.prompt.split('\n\n').at(-2));
          response.identity.envelope_sha256+='c'.repeat(22);
          const {protocol:_protocol,...dynamic}=report();
          Object.assign(response.review,dynamic,{assertions:dynamic.assertions.map(({index,...r})=>({...r,claim:acceptance[index-1]}))});
        }else response={...response,protocol:'skill-activity-result-v1',...request.identity};
      }
      change(response,review);
      const text=JSON.stringify(response,null,2);texts.push(text);
      const base=nativeAgentOperation({request:op},'inspect');delete base.action;
      const frozen=Object.fromEntries(['config_digest','profile_digest','command_digest','skills_digest','auth_identity_sha256',
        'codex_config_sha256','permissions_digest'].map(k=>[k,hash(k)]));
      Object.assign(frozen,{management_input_set:op.input_set,management_inputs_sha256:hash('原件目录'),management_revision:revision,
        management_skills_sha256:hash(JSON.stringify(skills)),source_digest:host.bundle_sha256,stdin_digest:op.input_digest,
        access:op.access,codex_config_present:false});
      const stdout=[{type:'thread.started'},{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text}},
        {type:'turn.completed'}].map(e=>JSON.stringify(e)).join('\n');
      return {...base,model,thinking,timeout_ms,deadline_ms,skill_ids,actual_cli_model:model,frozen,status:'completed',
        launch_state:'stopped',execution_stopped:true,result:{exit_code:0,child_exited:true,final_text:text,stdout,stderr:''}};
    }});
  const submitActivity=studioSubmitter(db,task,envelope,{submit,fetchFn:async(_,opts)=>{
    const body=JSON.parse(opts.body);callbacks.push(body.result.result);
    const row=children.get(body.task_id);row.payload.last_run_result=buildLastRunResult(body);row.status='completed';
    Object.assign(runs.get(body.task_id),{status:'success',ended_at:'now'});
    return {ok:true};
  }});
  const executeSkill=createInvocationActivityExecutor(db,{task,runId,submitActivity,pollMs:1,
    createTask:async(_,req)=>{
      if(reserved.has(req.source_id))return {...reserved.get(req.source_id),deduplicated:true};
      const id=randomUUID(),row=structuredClone({id,...req.task});
      children.set(id,row);reserved.set(req.source_id,{task_id:id,task:row});return reserved.get(req.source_id);
    },
    start:async({taskId,runId,source,context})=>{
      runs.set(taskId,{task_id:taskId,run_id:runId,status:'running',context:structuredClone({...context,source})});
      return {id:randomUUID()};
    }});
  return {invoke:()=>runInvocationActivities(db,task,runId,{executeSkill}),requests,texts,callbacks,proofs};
}

it('Studio 执行及独验无需模型抄身份，复用终态仍核对原始字节和同次运行',async()=>{
  const f=fixture({copyDrift:true});
  const {receipt,runtime}=await f.invoke();
  expect(f.requests).toHaveLength(2);
  expect(f.callbacks).toHaveLength(2);
  const copied=JSON.parse(f.texts[1]).identity?.envelope_sha256;
  expect(receipt?.outputs,'独验回传的身份摘要长度 '+(copied?.length??0)).toEqual(outputs);
  const [exec,review]=f.requests;
  expect(exec.prompt).toContain('studio-activity-work-v1');
  expect(review.prompt).toContain('studio-review-work-v1');
  expect(review.prompt).toContain(hash(f.texts[0]));
  const parts=review.prompt.split('\n\n');
  const subject=JSON.parse(parts.at(-1));
  expect(subject).toMatchObject({run_id:exec.run_id,task_id:exec.task_id,claimed_result:'success',
    execution_observation:{run_id:exec.run_id,task_id:exec.task_id,output_sha256:hash(f.texts[0])},
    contract:{acceptance},outputs,evidence:['ledger:fact'],side_effects:[]});
  const scope=review.prompt.slice(review.prompt.indexOf('核对原件'));
  expect(scope).toContain('宿主组装');
  expect(scope).toContain('claim');
  expect(scope).toContain('identity');
  expect(scope).toContain('缺证必须填 unknown');
  expect(scope).toContain('conflict');
  expect(JSON.parse(parts.at(-2)).assertions).toEqual(acceptance.map((_,i)=>({index:i+1,result:'unknown',basis:''})));
  expect(f.callbacks).toEqual(f.texts);
  expect(f.texts.map(t=>JSON.parse(t))).toEqual([work(),report()]);
  f.requests.forEach((r,i)=>expect(f.proofs.get(r.task_id)).toMatchObject({run_id:r.run_id,input_digest:hash(r.prompt),output_sha256:hash(f.texts[i])}));
  const verdict=runtime.activities[0].validator_verdict;
  expect(verdict.evidence.map(e=>e.claim)).toEqual(acceptance);
  expect(verdict.executor).toMatchObject({execution_task_id:exec.task_id,execution_run_id:exec.run_id,
    review_task_id:review.task_id,review_run_id:review.run_id});
  expect((await f.invoke()).receipt).toEqual(receipt);
  expect(f.requests).toHaveLength(2);
});

it.each([
  ['新请求返回旧协议',{legacy:true}],
  ['执行伪造身份',{change:(r,v)=>{if(!v)r.run_id='伪造';}}],
  ['执行角色错置',{change:(r,v)=>{if(!v)r.protocol=report().protocol;}}],
  ['执行缺证',{change:(r,v)=>{if(!v)r.evidence=[];}}],
  ['执行副作用',{change:(r,v)=>{if(!v)r.side_effects=['write'];}}],
  ['执行报错',{change:(r,v)=>{if(!v)r.error='error';}}],
  ['核验伪造摘要',{change:(r,v)=>{if(v)r.identity={envelope_sha256:'c'.repeat(86)};}}],
  ['核验错误角色',{change:(r,v)=>{if(v)r.protocol=work().protocol;}}],
  ['核验漏项',{change:(r,v)=>{if(v)r.assertions.pop();}}],
  ['核验乱序',{change:(r,v)=>{if(v)r.assertions.reverse();}}],
  ['核验重项',{change:(r,v)=>{if(v)r.assertions[1].index=1;}}],
  ['核验注入断言',{change:(r,v)=>{if(v)r.assertions[0].claim='其他要求';}}],
  ['核验无依据',{change:(r,v)=>{if(v)r.assertions[0].basis='其他材料';}}],
  ['核验状态未知',{change:(r,v)=>{if(v)r.assertions[0].result='unknown';}}],
  ['核验伪造冲突状态',{change:(r,v)=>{if(v)r.assertions[0].conflict=true;}}],
  ['核验越权',{change:(r,v)=>{if(v)r.external_effect='unknown';}}],
  ['核验内层报错',{change:(r,v)=>{if(v)r.assertions[0].error='error';}}],
  ['核验副作用',{change:(r,v)=>{if(v)r.side_effects=['write'];}}],
  ['核验提示串单',{editProof:(p,v)=>{if(v)p.input_digest=hash('另一份请求');}}],
  ['执行提示串单',{editProof:(p,v)=>{if(!v)p.input_digest=hash('旧请求');}}],
  ['执行交件调换',{editProof:(p,v)=>{if(!v)p.output_sha256=hash('其他输出');}}],
  ['核验指向其他子运行',{editProof:(p,v)=>{if(v)p.run_id=randomUUID();}}],
])('%s 不能作为成功原件',async(label,options)=>{
  const f=fixture(options);
  const result=await f.invoke();
  expect(f.requests).toHaveLength(label.startsWith('核验')?2:1);
  expect(result.receipt).toBeNull();
  expect(result.runtime.status).toBe('needs_review');
});

it('独验缺证与冲突保留 unknown 原件，由核验明确判 fail',async()=>{
  const f=fixture({change:(r,review)=>{
    if(!review)return;
    Object.assign(r,{verdict:'fail',missing:['原件读回失败'],agrees_with_claim:false});
    Object.assign(r.assertions[0],{result:'unknown',basis:'原件不存在'});
    Object.assign(r.assertions[1],{result:'unknown',conflict:true,basis:'两个登记不一致'});
  }});
  const result=await f.invoke();
  expect(result.receipt).toBeNull();
  expect(f.callbacks).toEqual(f.texts);
  expect(result.runtime.activities[0].validator_verdict).toMatchObject({verdict:'fail',reason:'independent_review_failed'});
});

it('核验必须给出独立完整指针，补充字段路径不能直接拼接在原指针上',async()=>{
  const glued=fixture({change:(r,v)=>{if(v)r.assertions[0].basis='读回 ledger:fact#/record 证实同单';}});
  expect((await glued.invoke()).receipt).toBeNull();
  expect(glued.callbacks).toEqual(glued.texts);
  const separated=fixture({change:(r,v)=>{
    if(v)r.assertions[0].basis='读回 ledger:fact #/record 证实同单';
  }});
  expect((await separated.invoke()).receipt?.outputs).toEqual(outputs);
  const [execute,review]=separated.requests;
  expect(review.prompt).toMatch(/basis.*原样.*独立.*空格.*中文标点/);
  expect(review.prompt).toContain(' evidence[n] #/');
  expect(execute.prompt).not.toContain(' evidence[n] #/');
});

it('合同要求报告缺口时，已核实的成本缺口是发现，独验自身缺证仍拒收',async()=>{
  const criteria=[acceptance[0],'核对运行记录并如实报告被查对象的成本缺口'];
  const finding='独立读回 ledger:fact ，确认被查对象缺少成本原件，不能确认成本达标';
  const mixed=fixture({criteria,change:(r,v)=>{if(v){
    r.assertions[1].basis=finding;
    r.missing=['已按合同报告被查对象的成本缺口'];
  }}});
  expect((await mixed.invoke()).receipt).toBeNull();
  const checked=fixture({criteria,change:(r,v)=>{if(v)r.assertions[1].basis=finding;}});
  const result=await checked.invoke();
  expect(result.receipt?.outputs).toEqual(outputs);
  expect(result.runtime.activities[0].validator_verdict.evidence[1]).toMatchObject({claim:criteria[1],basis:finding});
  const prompt=checked.requests[1].prompt;
  expect(prompt).toMatch(/合同.*报告缺口.*独立原件.*成本缺口.*basis.*不.*missing/);
  expect(prompt).toMatch(/本次核验.*原件.*缺失.*unknown.*missing.*非空.*fail/);
  expect(prompt).toContain('单方声明');
});

it('只有单方声明或本次核验缺原件，不能靠总评通过',async()=>{
  const f=fixture({change:(r,v)=>{
    if(v)Object.assign(r.assertions[1],{result:'unknown',basis:'仅有单方声明，未取得可验证原件'});
  }});
  expect((await f.invoke()).receipt).toBeNull();
  expect(f.requests).toHaveLength(2);
});

it('升级前的动态独验请求仍按原始指纹读回，改动冻结材料不能复用',()=>{
  const request={identity:{role:'validator',tenant_id:'default',execution_task_id:'task',execution_run_id:'run'},
    skill:{implementation:{revision},sha256:'b'.repeat(64),content:'只读核验'},subject:{contract:{acceptance},evidence:['ledger:fact']}};
  const child={task_id:'review-task',run_id:'review-run',result:JSON.stringify(report())};
  // 此摘要取自升级前相同请求的实际原生提示。
  const proof={protocol:'native-agent/v1',machine_id:'us-mac-m4',access:'management-read-only/v1',revision,
    input_digest:'388c260f72f94bca5009f7141809a62a7fe9e1ff505243ea82b74e5c593ebeb6'};
  const read=()=>studioWorkResult(child,{request,review:true},proof);
  expect(read().review.assertions.map(a=>a.claim)).toEqual(acceptance);
  request.subject.evidence=['ledger:other'];
  expect(read).toThrow(/原生请求/);
});
