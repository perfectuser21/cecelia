import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { it, expect, vi } from 'vitest';
import { validateInput } from '../../scripts/native-agent/config.mjs';
import { definitionDigest } from '../workflow-authoring/contracts.js';
import { activityInvocationPrompt, INVOCATION_RUNNER_POLICY, SKILL_INVOCATION_PROTOCOL } from '../orchestrator/skill-activity-adapter.js';
import { nativeAgentOperation } from '../lib/native-agent-protocol.js';
import { nativeAgentTransport } from '../lib/native-agent-transport.js';
import { independentReviewPrompt, independentReviewRequest } from './independent-review.js';
import { probeStudio, submitStudioActivity } from './studio.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const revision = 'a'.repeat(40);
const host = {machine_id:'us-mac-m4',bundle_sha256:hash('本机原生执行包')};
const model = 'gpt-6.2-astra';
const inputSet = hash('本次调用幂等键');
const text = JSON.stringify({protocol:'skill-activity-result-v1',outputs:{note:'原始子输出'}});
const content = name => '---\nname: '+name+'\nversion: 1.0.0\n---\n核对原始依据';
function snapshot() {
  const implementation={kind:'skill',repo:'perfectuser21/zenithjoy-skills',revision,version:'1.0.0',path:'activity-authoring/SKILL.md'};
  const skill_content=content('activity-authoring');
  const activity={implementation,skill_content,skill_sha256:hash(skill_content),skill_name:'activity-authoring',skill_version:'1.0.0',
    activity_contract:{validation:{kind:'independent'},acceptance:['读回实际原件']}};
  const verifier={implementation:{...implementation,path:'run-verify/SKILL.md'},content:content('run-verify'),sha256:hash(content('run-verify'))};
  const body={protocol:SKILL_INVOCATION_PROTOCOL,tenant_id:'default',mode:'released',target:{kind:'workflow',id:randomUUID()},
    input:{},input_sha256:definitionDigest({}),runner_policy:INVOCATION_RUNNER_POLICY,verifier,
    activities:[{...activity,key:'draft'},{...structuredClone(activity),key:'validate_cases'}]};
  return {...body,envelope_sha256:definitionDigest(body)};
}

function childFor(envelope) {
  const a=envelope.activities[0];
  const identity={task_id:randomUUID(),run_id:randomUUID(),attempt:1,tenant_id:envelope.tenant_id,target:envelope.target,
    input_sha256:envelope.input_sha256,slot_input_sha256:definitionDigest({}),envelope_sha256:envelope.envelope_sha256,activity:a.key,skill_sha256:a.skill_sha256};
  const request={identity,contract:a.activity_contract,input:{},skill:{content:a.skill_content,sha256:a.skill_sha256,implementation:a.implementation}};
  const child={task_id:randomUUID(),run_id:randomUUID(),task_type:'research',timeout_ms:10000,prompt:activityInvocationPrompt(request)};
  return {child,request};
}

const skills=['activity-authoring','run-verify'].map(name=>({path:name+'/SKILL.md',digest:'sha256:'+hash(content(name))}));
const ready={protocol:'native-agent/v1',ready:true,bundle_sha256:host.bundle_sha256,revision,skills,model};
const usage={input_tokens:80,output_tokens:16,cached_input_tokens:22};
function reply(start,status='completed') {
  const base=nativeAgentOperation({request:start},'inspect');
  delete base.action;
  const {model,thinking,timeout_ms,deadline_ms,skill_ids}=start;
  const frozen=Object.fromEntries(['config_digest','profile_digest','command_digest','skills_digest','auth_identity_sha256',
    'codex_config_sha256','permissions_digest'].map(key=>[key,hash(key)]));
  Object.assign(frozen,{management_input_set:inputSet,management_inputs_sha256:hash("原件目录"),management_revision:revision,management_skills_sha256:hash(JSON.stringify(skills)),source_digest:host.bundle_sha256,stdin_digest:start.input_digest,access:'management-read-only/v1',codex_config_present:false});
  const running=status==='running'||status==='unknown';
  const stdout=[{type:'thread.started'},{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text}},
    {type:'turn.completed',usage:{...usage,private:'不得回传'}}].map(x=>JSON.stringify(x)).join('\n');
  return {...base,model,thinking,timeout_ms,deadline_ms,skill_ids,actual_cli_model:model,frozen,status,
    launch_state:running?status:'stopped',execution_stopped:!running,
    ...(!running?{termination_scope:'known_process_group',result:{exit_code:0,child_exited:true,final_text:text,stdout,stderr:'不得回传'}}:{})};
}

function fixture(change=x=>x) {
  const envelope=snapshot(),{child,request}=childFor(envelope),calls=[];
  let start;
  const transport=vi.fn(async (remote,request,options)=>{
    calls.push(request);
    if(request.action==='start')start=request;
    const response=request.action==='management_ready'?structuredClone(ready):
      reply(start,request.action==='start'?'unknown':request.action==='cancel'?'cancelled':'completed');
    return change(response,request,options);
  });
  const options={env:{},request,review:false,inputSet,resolveHost:async()=>host,transport,pollMs:1,budget:{max_duration_s:5}};
  return {envelope,child,options,calls,run:()=>submitStudioActivity(child,envelope,options)};
}

it('核对 Mac Studio 固定执行包、单提交和全量去重技能，支持单活动与独立核验',async()=>{
  const {envelope,options,calls}=fixture();
  const expected={ready:true,...host,transport:'native-agent',model};
  await expect(probeStudio(envelope,options)).resolves.toEqual(expected);
  expect(calls[0]).toEqual({protocol:'native-agent/v1',action:'management_ready',revision,skills,model});
  const body=structuredClone(envelope);
  delete body.envelope_sha256;
  body.activities.pop();
  await expect(probeStudio({...body,envelope_sha256:definitionDigest(body)},options)).resolves.toEqual(expected);
});

it.each([{ready:false},{bundle_sha256:hash('旧包')},{revision:'b'.repeat(40)},{skills:skills.slice(0,1)},
  {model:'other'},{extra:true}])('拒绝错误或不完整的原生就绪证明 %j',async changes=>{
  const {envelope,options,run,calls}=fixture(row=>({...row,...changes}));
  await expect(probeStudio(envelope,options)).resolves.toMatchObject({ready:false,code:expect.any(String)});
  await expect(run()).rejects.toMatchObject({executionStopped:true});
  expect(calls.every(c=>c.action==='management_ready')).toBe(true);
});

it.each(['host','tenant','revision','content','duplicate'])('拒绝 %s 漂移，未发出 SSH 操作',async field=>{
  const {envelope,options,run,calls}=fixture();
  if(field==='host')options.resolveHost=async()=>({...host,machine_id:'xian-mac-m4'});
  if(field==='tenant')envelope.tenant_id='other';
  if(field==='revision')envelope.activities[1].implementation.revision='b'.repeat(40);
  if(field==='content')envelope.verifier.content+='改写';
  if(field==='duplicate'){
    const a=envelope.activities[1];a.skill_content+='冲突';a.skill_sha256=hash(a.skill_content);
  }
  delete envelope.envelope_sha256;
  envelope.envelope_sha256=definitionDigest(envelope);
  await expect(probeStudio(envelope,options)).resolves.toMatchObject({ready:false});
  await expect(run()).rejects.toMatchObject({executionStopped:true});
  expect(calls).toHaveLength(0);
});

it('每次重新核对版本，只启动一次。按原身份读回子输出，回执仅保留证明和数值用量',async()=>{
  const {envelope,child,options,calls,run}=fixture();
  await probeStudio(envelope,options);
  const {text:raw,receipt}=await run();
  expect(calls.map(r=>r.action)).toEqual(['management_ready','management_ready','start','inspect']);
  const request=calls[2];
  validateInput(request);
  validateInput(calls[3]);
  expect(child.prompt).not.toContain('CECELIA_MANAGEMENT_INPUTS');
  expect(request.prompt).toContain('CECELIA_MANAGEMENT_INPUTS');
  expect(child.prompt).toContain('缺证返回 error。');
  expect(request.prompt).not.toContain('缺证返回 error。');
  expect(request.prompt).toContain('缺少本次验收必需原件仍返回 error');
  expect(request.prompt).toContain('按合同报告缺口');
  expect(request.prompt).toContain('单独的原件指针');
  expect(request.prompt).toContain('studio-activity-work-v1');
  expect(request.prompt).not.toContain('skill-activity-result-v1');
  expect(request.prompt).toContain(envelope.activities[0].skill_content);
  expect(request).toMatchObject({tenant:'default',department:'main',role:'agent',account_ref:'brain-default',
    task_id:child.task_id,run_id:child.run_id,input_digest:hash(request.prompt),skill_ids:[],
    access:'management-read-only/v1',model,thinking:'medium',revision,skills,input_set:inputSet});
  expect(request.timeout_ms).toBeGreaterThan(0);
  expect(request.timeout_ms).toBeLessThanOrEqual(5000);
  expect(calls[3]).toEqual(nativeAgentOperation({request},'inspect'));
  expect(raw).toBe(text);
  expect(receipt).toMatchObject({...host,model,revision,run_id:child.run_id,input_digest:hash(request.prompt),
    status:'completed',execution_stopped:true,output_sha256:hash(text),usage,input_set:inputSet});
  expect(JSON.stringify(receipt)).not.toMatch(/不得回传|原始子输出|auth_identity|skill_content|prompt|stderr/);
});

it('启动应答丢失只检查原运行，不二次启动',async()=>{
  const {calls,run}=fixture((row,r)=>{if(r.action==='start')throw Error('断开');return row;});
  await expect(run()).resolves.toMatchObject({text});
  expect(calls.map(r=>r.action)).toEqual(['management_ready','start','inspect']);
});

it.each(['identity','model','profile','stopped','output','input-set','revision','manifest','tool'])('子回执 %s 无效时不接受产物',async field=>{
  const {run,calls}=fixture((row,r)=>{
    if(r.action==='inspect'){
      if(field==='model')row.actual_cli_model='gpt-6.2-sol';
      if(field==='identity')row.run_id=randomUUID();
      if(field==='input-set')row.frozen.management_input_set=hash('其他单');
      if(field==='revision')row.frozen.management_revision='b'.repeat(40);
      if(field==='manifest')row.frozen.management_skills_sha256=hash('旧目录');
      if(field==='tool')row.result.stdout=withItem(row.result.stdout,'mcp_tool_call');
      if(field==='profile')row.frozen.permissions_digest=hash('漂移');
      if(field==='stopped')row.execution_stopped=false;
      if(field==='output')row.result.final_text='夹杂说明 '+text;
    }
    return row;
  });
  await expect(run()).rejects.toThrow();
  expect(calls.filter(c=>c.action==='start')).toHaveLength(1);
});

it('撤销仅使用原身份，必须确认停止',async()=>{
  const ctrl=new AbortController();
  const {run,calls,options}=fixture((row,r)=>{if(r.action==='start')ctrl.abort();return row;});
  options.signal=ctrl.signal;
  await expect(run()).rejects.toMatchObject({executionStopped:true});
  expect(calls.map(r=>r.action)).toEqual(['management_ready','start','cancel']);
  validateInput(calls[2]);
  expect(calls[2]).toEqual(nativeAgentOperation({request:calls[1]},'cancel'));
});

function withItem(stdout,type) {
  const lines=stdout.split('\n');
  lines.splice(2,0,JSON.stringify({type:'item.completed',item:{type,command:'不得回传'}}));
  return lines.join('\n');
}

it('原生主机解析只切换管理版本根目录，不改普通发布，也不把输入集带入探活',async()=>{
  const {envelope,options}=fixture();
  const env={BRAIN_NATIVE_AGENT_RELEASE_ROOT:'/opt/fixture/native-agent/releases'};
  let sent;
  const spawnFn=vi.fn(()=>{
    const stream=new EventEmitter();
    stream.stdin=new PassThrough();
    stream.stdout=new PassThrough();
    stream.stderr=new PassThrough();
    stream.stdin.once('data',bytes=>{
      sent=JSON.parse(bytes.toString());
      stream.stdout.end(JSON.stringify({...ready,bundle_sha256:sentHost.bundle_sha256}));
      stream.emit('close');
    });
    return stream;
  });
  let sentHost;
  const transport=(h,request,opts)=>{
    sentHost=h;
    return nativeAgentTransport(h,request,{...opts,spawnFn});
  };
  const result=await probeStudio(envelope,{...options,env,resolveHost:undefined,transport});
  expect(result.ready).toBe(true);
  const [command,args]=spawnFn.mock.calls[0];
  const base='/opt/fixture/native-agent/management/releases/'+result.bundle_sha256;
  expect(command).toBe('ssh');
  expect(args.at(-1)).toBe("node '"+base+"/scripts/native-agent/cli.mjs' '"+base+"/operator-config.json' '"+result.bundle_sha256+"'");
  expect(sent).toEqual({protocol:'native-agent/v1',action:'management_ready',revision,skills,model});
  expect(env.BRAIN_NATIVE_AGENT_RELEASE_ROOT).toBe('/opt/fixture/native-agent/releases');
});

it.each(['same','other-set','changed-file'])('独立核验使用本次原件、同提交核验技能和单独运行号 %s',async variation=>{
  const {options,child,calls,run,envelope}=fixture((row,r)=>{
    if(r.action==='inspect')row.result.stdout=withItem(row.result.stdout,'command_execution');
    return row;
  });
  const {identity,contract,input}=options.request;
  const outputs={},evidence=['ledger:observed'],side_effects=[];
  const execution={task_id:randomUUID(),run_id:randomUUID(),identity,
    result:{protocol:'skill-activity-result-v1',outputs,evidence,side_effects}};
  execution.observation={task_id:execution.task_id,run_id:execution.run_id,input_set:inputSet,management_inputs_sha256:hash('原件目录')};
  if(variation==='other-set')execution.observation.input_set=hash('另一套材料');
  if(variation==='changed-file')execution.observation.management_inputs_sha256=hash('被替换的原件');
  options.request=independentReviewRequest(envelope,execution,{identity,activity:identity.activity,contract,input,outputs,evidence,side_effects});
  options.review=true;
  child.prompt=independentReviewPrompt(options.request,child);
  if(variation!=='same'){
    await expect(run()).rejects.toThrow();
    return;
  }
  const {receipt}=await run();
  expect(receipt.run_id).toBe(child.run_id);
  expect(receipt.run_id).not.toBe(execution.run_id);
  expect(calls[1].prompt).toContain(envelope.verifier.content);
  expect(calls[1].prompt).toContain('studio-review-work-v1');
  expect(calls[1].prompt).not.toContain('skill-activity-review-v1');
  expect(calls[1].prompt).toContain(execution.run_id);
  expect(calls[1].prompt).toContain(hash('原件目录'));
  expect(JSON.stringify(receipt)).not.toContain('不得回传');
  child.run_id=execution.run_id;
  child.prompt=independentReviewPrompt(options.request,child);
  await expect(run()).rejects.toMatchObject({executionStopped:true});
  expect(calls.filter(c=>c.action==='start')).toHaveLength(1);
});

it.each(['prompt','request','skill','missing','invalid','unrelated','aborted'])('拒绝越权或未绑定子请求 %s',async field=>{
  const {options,child,calls,run}=fixture();
  if(field==='prompt')child.prompt+='更换执行内容';
  if(field==='request')options.request.input={ref:'另一单'};
  if(field==='skill')options.request.skill.content='其他技能';
  if(field==='missing')delete options.inputSet;
  if(field==='invalid')options.inputSet='../其他目录';
  if(field==='unrelated')options.request.identity.envelope_sha256=hash('其他调用');
  if(field==='aborted')options.signal=AbortSignal.abort();
  if(field!=='prompt')child.prompt=activityInvocationPrompt(options.request);
  await expect(run()).rejects.toMatchObject({executionStopped:true});
  expect(calls).toHaveLength(0);
});

it('预算耗尽只撤销一次，未确认进程停止时保留未知状态',async()=>{
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  try {
    const {run,calls,options}=fixture((row,r)=>{
      if(r.action==='start')now+=6000;
      if(r.action==='cancel')throw Error('未收到撤销结果');
      return row;
    });
    await expect(run()).rejects.toMatchObject({executionStopped:false});
    expect(calls.map(c=>c.action)).toEqual(['management_ready','start','cancel']);
    expect(options.transport.mock.calls.at(-1)[2].timeoutMs).toBeLessThanOrEqual(7000);
  } finally {clock.mockRestore();}
});

it('读回较久时由原活动回调报告心跳，不携带任务正文',async()=>{
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  try {
    const {run,child,options}=fixture((row,r)=>{
      if(r.action==='start')now+=5100;
      return row;
    });
    options.budget.max_duration_s=10;
    options.onHeartbeat=vi.fn();
    await expect(run()).resolves.toMatchObject({text});
    expect(options.onHeartbeat).toHaveBeenCalledWith({stage:'waiting_child_readback',child_task_id:child.task_id,child_run_id:child.run_id});
  } finally {clock.mockRestore();}
});

it('取消回执只有停止标记但仍为未知状态，不确认停止',async()=>{
  const ctrl=new AbortController();
  const {run,options}=fixture((row,r)=>{
    if(r.action==='start')ctrl.abort();
    if(r.action==='cancel')row.status='unknown';
    return row;
  });
  options.signal=ctrl.signal;
  await expect(run()).rejects.toMatchObject({executionStopped:false});
});

it.each(['exec','wait','unexpected'])('Mac Studio Astra 的工具事件只允许正常执行和等候 %s',async tool=>{
  const {run}=fixture((row,r)=>{
    if(r.action==='inspect'){
      const lines=row.result.stdout.split('\n');
      lines.splice(2,0,...['item.started','item.completed'].map(type=>JSON.stringify({type,item:{type:'tool_call',tool,id:'item_2'}})));
      row.result.stdout=lines.join('\n');
    }
    return row;
  });
  if(tool==='unexpected')await expect(run()).rejects.toMatchObject({executionStopped:true});
  else await expect(run()).resolves.toMatchObject({text});
});
