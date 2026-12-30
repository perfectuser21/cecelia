import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {definitionDigest} from '../workflow-authoring/contracts.js';
import {compileInvocation} from './invocation-plan.js';
import {activityInvocationPrompt,assertSkillEnvelope,createSkillEnvelope,runSkillInvocation} from './skill-activity-adapter.js';

const repo='perfectuser21/zenithjoy-skills',revision='a'.repeat(40),path='run-verify/SKILL.md';
const skillId='11111111-1111-4111-8111-111111111111';
const schema={type:'object',properties:{text:{type:'string'}},required:['text']};
const input={text:'实际交件'};
const skill=name=>'---\nname: '+name+'\ndescription: |\n  单次核验\nmetadata:\n  version: "2.3.4"\n---\n核对原件\n';
const digest=s=>createHash('sha256').update(s).digest('hex');
const verifier={content:skill('run-verify'),sha256:digest(skill('run-verify')),
  implementation:{kind:'skill',repo,path,revision,version:'2.3.4'}};
function sample(validation={kind:'independent'}){
  const source={repo,ref:'check-order/workflow.json',revision};
  const doc={key:'check_order',input_schema:schema,output_schema:schema,runtime:{transport:'codex-bridge'},
    activities:[{key:'check',executor_kind:'agent',acceptance:['核对原件'],validation,mutation_intent:'none',
      implementation:{kind:'skill',repo,path:'check-order/SKILL.md',skill_id:skillId,revision:'contract',version:'2.3.4'},
      input_schema:schema,output_schema:schema,input_mapping:{text:'$input.text'}}]};
  const plan=compileInvocation({...doc,source},{skills:[{id:skillId,status:'active'}]},{input});
  const files={[source.ref]:JSON.stringify(doc),'check-order/SKILL.md':skill('check-order'),[path]:verifier.content};
  const readFile=vi.fn(async file=>files[file.path]);
  const identity={plan,input,input_sha256:definitionDigest(input),tenant_id:'default',target:{kind:'workflow'}};
  return {make:()=>createSkillEnvelope(identity,{readFile}),identity,files,readFile};
}

it('中央独立核验只从已核对的工作流提交读取固定核验技能',async()=>{
  const {identity,make,readFile}=sample();
  identity.verifier={path:'other/SKILL.md',revision:'b'.repeat(40)};
  const envelope=await make();
  expect(envelope.verifier).toEqual(verifier);
  expect(readFile).toHaveBeenCalledWith({repo,path,revision});
  assertSkillEnvelope(envelope);
  const bad=sample();
  bad.identity.plan.activities[0].activity_contract.acceptance=['擅改合同'];
  await expect(bad.make()).rejects.toThrow();
  expect(bad.readFile.mock.calls.some(([f])=>f.path===path)).toBe(false);
});

it('禁止在核验声明中另选来源，缺原件、冒名、缺版本、空正文或超出总量均拒绝',async()=>{
  await expect(sample({kind:'independent',path:'other/SKILL.md'}).make()).rejects.toThrow();
  for(const body of [undefined,skill('other'),verifier.content.replace('2.3.4',''),
    verifier.content.replace('2.3.4','latest'),verifier.content.replace('核对原件',''),verifier.content+'x'.repeat(512*1024-verifier.content.length-20)]){
    const {make,files}=sample();
    files[path]=body;
    await expect(make()).rejects.toThrow();
  }
});

it('即使重算调用快照摘要，核验来源、版本和全文仍须匹配',async()=>{
  const original=await sample().make();
  for(const change of [
    e=>delete e.verifier,e=>e.verifier.implementation.revision='b'.repeat(40),e=>e.verifier.implementation.path='other/SKILL.md',
    e=>e.verifier.implementation.repo='other/repo',e=>e.verifier.implementation.version='1.0.0',
    e=>e.verifier.content+='篡改',e=>e.verifier.sha256='0'.repeat(64),
    e=>{e.verifier.content=skill('other');e.verifier.sha256=digest(e.verifier.content);},
  ]){
    const e=structuredClone(original);
    change(e);
    delete e.envelope_sha256;
    e.envelope_sha256=definitionDigest(e);
    expect(()=>assertSkillEnvelope(e)).toThrow();
  }
});

it('核验模板只向执行者索取证据和副作用，核验者收到本次尝试及剩余时间',async()=>{
  const envelope=await sample().make();
  let prompt;
  const validator=vi.fn(async()=>({verdict:'pass',evidence:['独立核验记录']}));
  const result=await runSkillInvocation(envelope,'task','run',{
    commander:{status:'unavailable',notify:async()=>({action:'none'}),isAborted:()=>false},validator,
    executeSkill:async request=>{
      prompt=activityInvocationPrompt(request);
      return {protocol:'skill-activity-result-v1',...request.identity,outputs:input,evidence:['原件/1'],side_effects:[]};
    },
  });
  expect(result.runtime.status).toBe('completed');
  expect(prompt).toContain('"side_effects":[]');
  expect(prompt).toContain('"evidence":[');
  expect(prompt).not.toContain(verifier.content);
  const [[request,options]]=validator.mock.calls;
  expect(request).toMatchObject({identity:{attempt:1},side_effects:[],evidence:['原件/1']});
  expect(options.remaining_ms).toBeGreaterThan(0);
  expect(options.signal).toBeInstanceOf(AbortSignal);
});

it('未声明独立核验的旧活动不读取或暴露核验模板',async()=>{
  const {make,readFile}=sample({kind:'schema'});
  const envelope=await make();
  expect(envelope).not.toHaveProperty('verifier');
  expect(readFile.mock.calls.some(([f])=>f.path===path)).toBe(false);
  const prompt=activityInvocationPrompt({identity:{},contract:{},skill:{sha256:'摘要',content:'旧技能'}});
  expect(prompt).not.toContain('"side_effects"');
  expect(prompt).not.toContain('"evidence"');
});
