import { describe, expect, it } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { validateInput } from '../../../scripts/native-agent/config.mjs';
const access='coding-investigation-read-only/v1';
const r={protocol:'native-agent/v1',action:'start',task_id:randomUUID(),run_id:randomUUID(),request_nonce:randomUUID(),tenant:'default',
  department:'coding-investigation',role:'research',account_ref:'brain-default',model:'gpt-6.2-sol',thinking:'medium',prompt:'测试',
  skill_ids:[],timeout_ms:60000,deadline_ms:Date.now()+60000,input_digest:createHash('sha256').update('测试').digest('hex')};
describe('正式原生执行器的专用调查合同',()=>{
  it('拒绝专用身份使用通用可写模式，只允许已固定的只读模式',()=>{
    expect(()=>validateInput(r)).toThrow();
    expect(()=>validateInput({...r,access})).not.toThrow();
    expect(()=>validateInput({...r,access,skill_ids:['dev']})).toThrow();
    expect(()=>validateInput({...r,access,department:'dev'})).toThrow();
  });
  it('从官方 CLI 最终消息验证证据，拒绝工具事件和材料之外的引用',async()=>{
    const { investigationHandoff }=await import('../coding-investigation-native.js');
    const path='a.yml', blob_sha='1'.repeat(40);
    const files=[{path,blob_sha,scope:'ci'}];
    const output={decision:'continue',intent:'CI 通过后继续跟进',acceptance:['CI 通过时跟进'],evidence:[{path,blob_sha}]};
    const result=(v,events=[])=>({final_text:JSON.stringify(v),stdout:[{type:'thread.started'},{type:'turn.started'},...events,
      {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(v)}},{type:'turn.completed'}].map(x=>JSON.stringify(x)).join('\n')});
    expect(investigationHandoff(r.task_id,files,result(output)).next_steps[0].map_scope_hint).toEqual(['ci']);
    expect(()=>investigationHandoff(r.task_id,files,result({...output,evidence:[{path:'elsewhere',blob_sha}]}))).toThrow();
    expect(()=>investigationHandoff(r.task_id,files,result(output,[{type:'item.completed',item:{type:'command_execution'}}]))).toThrow();
    expect(()=>investigationHandoff(r.task_id,files,result(output,[{type:'item.completed',item:{type:'error',message:'Code Mode is unavailable'}}]))).toThrow();
    expect(investigationHandoff(r.task_id,files,result({decision:'clarify',question:'请确认发布分支'})).next_steps).toEqual([]);
  });
});

it('专用 Codex 调查在原生 argv 明确关闭可执行 Code Mode，保留只读与禁工具约束',async()=>{
  const {mkdtemp,mkdir,writeFile,rm,realpath}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {investigationInvocation}=await import('../../../scripts/native-agent/investigation.mjs');
  const root=await realpath(await mkdtemp(join(tmpdir(),'investigation-cli-test-')));
  try{
    const home=join(root,'auth');
    await mkdir(home,{mode:0o700});
    await writeFile(join(home,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'fixture-only'}),{mode:0o600});
    const {args}=investigationInvocation({config:{state_dir:root}},{home:root,codex_home:home,auth_mode:'api-only',
      command:'/test/codex',model_aliases:{'gpt-6.2-sol':'gpt-6.2-sol'}},r);
    const disabled=args.filter((_,i)=>i&&args[i-1]==='--disable');
    expect(disabled).toEqual(expect.arrayContaining(['code_mode_host','code_mode','shell_tool','unified_exec']));
    expect(args.join(' ')).toContain(':read-only');
  } finally {await rm(root,{recursive:true,force:true});}
});

it('原提交的只读上下文与实际改动文件分别引用，不能充当写入归属或覆盖点名目标',async()=>{
  const {investigationHandoff}=await import('../coding-investigation-native.js');
  const target={path:'workflows/review.yml',blob_sha:'a'.repeat(40)};
  const context={path:'README.md',blob_sha:'b'.repeat(40)};
  const files=[{...target,scope:'review'},{...context,scope:null}];
  const output={decision:'continue',intent:'让评审完成后的下一步可执行',acceptance:['逆序事件也能完成'],
    evidence:[target],context_evidence:[context]};
  function handoff(changes={},origin={}) {
    const final_text=JSON.stringify({...output,...changes});
    const stdout=[{type:'thread.started'},{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text:final_text}},
      {type:'turn.completed'}].map(row=>JSON.stringify(row)).join('\n');
    return investigationHandoff(r.task_id,files,{stdout,final_text},origin);
  }
  expect(handoff()).toMatchObject({verdict:'PASS',context_evidence:[context],next_steps:[
    {map_scope_hint:['review'],coding_investigation:{evidence:[target]}}]});
  expect(handoff({},{requested_paths:[context.path]})).toMatchObject({verdict:'NEEDS_INPUT',next_steps:[]});
  expect(handoff({evidence:[context],context_evidence:[target]})).toMatchObject({verdict:'NEEDS_INPUT',next_steps:[]});
  for(const context_evidence of [[target],[context,context],[{...context,blob_sha:'c'.repeat(40)}],
    [{...context,path:'x'.repeat(1025)}],null,'README.md']){
    expect(()=>handoff({context_evidence})).toThrow();
  }
  expect(()=>handoff({evidence:[target,target]})).toThrow();
});

it('仅豁免真实 CLI 在 turn 前发出的唯一禁用 Code Mode 通告，错误与混乱时序保持拒绝',async()=>{
  const {investigationHandoff}=await import('../coding-investigation-native.js');
  const thread={type:'thread.started',thread_id:'fixture'},start={type:'turn.started'},completed={type:'turn.completed'};
  const notice={type:'item.completed',item:{id:'item_0',type:'error',
    message:'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.'}};
  const final_text=JSON.stringify({decision:'clarify',question:'请确认交付范围。'});
  const answer={type:'item.completed',item:{id:'item_1',type:'agent_message',text:final_text}};
  const read=events=>investigationHandoff(r.task_id,[],{final_text,stdout:events.map(e=>JSON.stringify(e)).join('\n')});
  expect(read([thread,notice,start,answer,completed]).verdict).toBe('NEEDS_INPUT');
  expect(read([thread,start,answer,completed]).verdict).toBe('NEEDS_INPUT');
  const notInstalled={...notice,item:{...notice.item,message:'Code Mode is unavailable because codex-code-mode-host was not found.'}};
  for(const events of [[thread,start,notice,answer,completed],[thread,notice,notice,start,answer,completed],
    [notice,thread,start,answer,completed],[thread,notInstalled,start,answer,completed],
    [thread,{...notice,item:{...notice.item,extra:'unverified'}},start,answer,completed],
    [thread,{...notice,item:{...notice.item,message:notice.item.message+' '}},start,answer,completed],
    [thread,notice,start,{type:'item.completed',item:{type:'command_execution'}},answer,completed],
    [thread,notice,start,answer,{type:'turn.failed'},completed],[thread,notice,completed,start,answer],
    [thread,notice,start,completed,answer],[thread,notice,start,answer,completed,completed],
    [thread,notice,start,start,answer,completed]])expect(()=>read(events)).toThrow();
});
