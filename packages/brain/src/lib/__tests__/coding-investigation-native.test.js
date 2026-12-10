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
    const result=(v,events=[])=>({final_text:JSON.stringify(v),stdout:[...events,
      {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(v)}},{type:'turn.completed'}].map(x=>JSON.stringify(x)).join('\n')});
    expect(investigationHandoff(r.task_id,files,result(output)).next_steps[0].map_scope_hint).toEqual(['ci']);
    expect(()=>investigationHandoff(r.task_id,files,result({...output,evidence:[{path:'elsewhere',blob_sha}]}))).toThrow();
    expect(()=>investigationHandoff(r.task_id,files,result(output,[{type:'item.completed',item:{type:'command_execution'}}]))).toThrow();
    expect(investigationHandoff(r.task_id,files,result({decision:'clarify',question:'请确认发布分支'})).next_steps).toEqual([]);
  });
});
