import {test,expect,vi} from 'vitest';
import {verifySkillReadback,codexWorkerArgs} from '../../../scripts/commander-workflow/skill-protocol.mjs';
const request={task_id:'t',run_id:'r',run_tag:'tag',workflow:'101',activity:'collect',attempt:1,nonce:'n',checks:['policy','product']};
const valid=()=>({identity:Object.fromEntries(['task_id','run_id','run_tag','workflow','activity','attempt'].map(k=>[k,request[k]])),nonce:'n',outcome:'passed',checks:request.checks.map(id=>({id,status:'passed',evidence:[{source:'db:row',observation:{exists:true}}]})),output:{actual:42}});
test('独立readback核对完整identity、nonce、所有checks和真实证据',()=>{expect(verifySkillReadback(valid(),request).output).toEqual({actual:42});for(const mutate of [v=>v.identity.run_id='other',v=>v.nonce='old',v=>v.checks.pop(),v=>v.checks[0].evidence=[],v=>v.checks[0].evidence[0].observation={},v=>v.checks[0].status='unknown',v=>v.checks.push(v.checks[0])]){const v=valid();mutate(v);expect(()=>verifySkillReadback(v,request)).toThrow();}});
test('empty只在显式许可活动接受，提案输出不是真值',()=>{const v=valid();v.outcome='empty';expect(()=>verifySkillReadback(v,request)).toThrow();expect(verifySkillReadback(v,request,{allowEmpty:true}).output).toEqual({actual:42});});
test('同workflow新活动恢复同一Codex thread，拥有工具而非Judge',()=>{expect(codexWorkerArgs({args:['-c','sandbox_mode="danger-full-access"']},'thread-1','out')).toEqual(['-c','sandbox_mode="danger-full-access"','exec','resume','--json','--skip-git-repo-check','-o','out','thread-1','-']);});
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRuntime} from '../../../scripts/commander-workflow/skill-adapter.mjs';
import {frozenNodeCommand} from './fixtures/frozen-node-command.js';
test.each([['通过',true],['拒绝',false]])('API Activity 走原监督器与独立检查器：%s',async(_label,accept)=>{
 const real=process.env.FOUNDATION_REAL_ACTIVITY_API==='1',realKey=process.env.FOUNDATION_REAL_ACTIVITY_KEY;
 if(real&&!realKey)throw Error('real_activity_api_key_missing');
 if(real)delete process.env.FOUNDATION_REAL_ACTIVITY_KEY;
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'commander-api-activity-'));fs.chmodSync(root,0o700);
 const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 fs.writeFileSync(path.join(root,'tool.mjs'),"import fs from 'node:fs';fs.appendFileSync('effects','x');console.log(JSON.stringify({state:'terminal'}));");
 fs.writeFileSync(path.join(root,'check.cjs'),`const fs=require('fs');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const r=JSON.parse(s);const ok=r.phase==='start'||(${accept}&&fs.readFileSync('effects','utf8')==='x');console.log(JSON.stringify({identity:Object.fromEntries(['task_id','run_id','run_tag','workflow','activity','attempt'].map(k=>[k,r[k]])),nonce:r.nonce,outcome:ok?'passed':'failed',retryable:false,external_effect:'known',checks:r.checks.map(id=>({id,status:ok?'passed':'failed',expected:'accepted',actual:ok?'accepted':'rejected',reason:'fixture-check',evidence:[{source:'fixture-product',observation:{verified:ok}}]})),output:{verified:42}}));});`);
 fs.writeFileSync(path.join(root,'skill.txt'),'调用 diagnostic 工具');fs.writeFileSync(path.join(root,'tools.txt'),'只使用登记工具');
 const mock=path.join(root,'mock.mjs');fs.writeFileSync(mock,`const s='sess_one',t='turn_one',a={type:'function_call',turn_id:t,call_id:'call_one',name:'worker_tool',arguments:{kind:'diagnostic',args:[]}};const e=(type,x={})=>({type,session_id:s,...x});const events=[{type:'agent.session.created',session:{id:s}},e('agent.session.turn.created',{turn:{id:t,subagent_id:null}}),e('agent.session.requires_action',{session:{id:s,required_actions:[a]}}),e('agent.session.turn.output_text.done',{turn_id:t,item_id:'m',output_index:0,content_index:0,text:'{\"outputs\":{\"ok\":true}}'}),e('agent.session.turn.completed',{turn:{id:t,subagent_id:null,status:'completed'}})];globalThis.fetch=async(u,o)=>{if(u.endsWith('/sessions')&&o.method==='POST')return new Response(events.map(x=>'data: '+JSON.stringify(x)+'\\n\\n').join(''));if(u.endsWith('/'+s)&&!o.method)return Response.json({id:s,required_actions:[a]});if(u.endsWith('/events'))return new Response(null,{status:202});if(o.method==='DELETE')return Response.json({id:s,object:'agent.session.deleted',deleted:true});throw Error('unexpected');};`);
 const checker={command:process.execPath,command_sha256:sha(process.execPath),entry:'check.cjs',start_checks:['authority'],required_checks:['product']};
 const host_tools={...frozenNodeCommand(root),entry:'tool.mjs',kinds:['diagnostic'],timeout_ms:2000,response_paths:['state']};
 const profile={cwd:root,files:Object.fromEntries(['skill.txt','tools.txt','check.cjs','tool.mjs'].map(file=>[file,sha(path.join(root,file))])),skill_runtime:{control_dir:'control',tools:'tools.txt',activity_provider:'openai_agents',tool_isolation:'registered_only',host_tools,activities:{collect:{skill:'skill.txt',checker,capability_kinds:['diagnostic']}}}};
 const deadline=Date.now()+(real?150000:12000),identity={task_id:'task',run_id:'run',activity_key:'collect',action_id:'a'.repeat(64),definition_sha256:'b'.repeat(64)};
 const activity={key:'collect',acceptance:{description:'验证业务效果',document:{required_host_tools:['diagnostic']}},budget:{max_duration_s:real?140:10,heartbeat_s:1},runtime:{phase:'source',protocol:'json-stdio-v1',entry:'unused',executor_kind:'agent'}};
 const run={task_id:'task',run_id:'run',definition_sha256:identity.definition_sha256,deadline_ms:deadline,input:{run_tag:'tag'},contract:{workflow:'fixture',activities:[activity]}};
 const previous=process.env.NODE_OPTIONS;if(!real)process.env.NODE_OPTIONS=`--import=${mock}`;
 try{
  const ledger={beginAttempt:()=>undefined,beginCall:vi.fn(()=>({call_id:'test-call'})),finishCall:vi.fn(),beginObservation:()=>undefined};
  const runtime=await createRuntime({profile,run,ledger,verifySource:async()=>{},agentApi:{apiKey:real?realKey:'fixture-secret',model:real?'gpt-6-astra':'fixture-model'}});
  const result=await runtime.executeActivity(activity,{run_tag:'tag'},{identity,cwd:root,deadlineMs:deadline});
  expect(result.status).toBe(accept?'completed':'needs_review');if(accept)expect(result.outputs).toEqual({verified:42});
  expect(ledger.beginCall).toHaveBeenCalledWith(expect.objectContaining({role:'activity',provider:'openai_agents',auth_mode:'api'}));
  expect(ledger.finishCall).toHaveBeenCalledWith('test-call',expect.objectContaining({status:'completed',usage:null}));
  expect(fs.readFileSync(path.join(root,'effects'),'utf8')).toBe('x');
 }finally{if(previous===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=previous;if(real)process.env.FOUNDATION_REAL_ACTIVITY_KEY=realKey;fs.rmSync(root,{recursive:true,force:true});}
},170000);
test('真实监督进程执行工具worker，下一活动续同thread且只传播独立输出',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'commander-skill-'));fs.chmodSync(root,0o700);
 const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 fs.writeFileSync(path.join(root,'codex.cjs'),`const fs=require('fs');let prompt='';process.stdin.on('data',d=>prompt+=d);process.stdin.on('end',()=>{fs.appendFileSync('prompts.jsonl',JSON.stringify(prompt)+'\\n');fs.appendFileSync('envs.jsonl',JSON.stringify({key:process.env.COMMANDER_ACTIVITY_KEY,input:process.env.COMMANDER_ACTIVITY_INPUT_FILE})+'\\n');fs.appendFileSync('calls.jsonl',JSON.stringify(process.argv)+'\\n');fs.writeFileSync(process.argv[process.argv.indexOf('-o')+1],JSON.stringify({untrusted:999}));console.log(JSON.stringify({type:'thread.started',thread_id:'same-thread'}));});`);
 fs.writeFileSync(path.join(root,'check.cjs'),`let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const r=JSON.parse(s);console.log(JSON.stringify({identity:Object.fromEntries(['task_id','run_id','run_tag','workflow','activity','attempt'].map(k=>[k,r[k]])),nonce:r.nonce,outcome:'passed',checks:r.checks.map(id=>({id,status:'passed',evidence:[{source:'fixture-product',observation:{verified:true}}]})),output:{verified:42}}));});`);
 fs.writeFileSync(path.join(root,'skill.txt'),'执行当前活动');fs.writeFileSync(path.join(root,'tools.txt'),'允许工具');
 const checker={command:process.execPath,command_sha256:sha(process.execPath),entry:'check.cjs',start_checks:['authority'],required_checks:['product']};
 const profile={cwd:root,files:{'skill.txt':sha(path.join(root,'skill.txt')),'tools.txt':sha(path.join(root,'tools.txt')),'check.cjs':sha(path.join(root,'check.cjs'))},skill_runtime:{control_dir:'control',tools:'tools.txt',codex:{command:process.execPath,command_sha256:sha(process.execPath),args:[path.join(root,'codex.cjs')]},activities:{one:{skill:'skill.txt',checker},two:{skill:'skill.txt',checker}}}};
 const hashes=Object.fromEntries(Array.from({length:317},(_,i)=>['/frozen/program-'+i+'.mjs','a'.repeat(64)]));
 const run={task_id:'task',run_id:'run',input:{run_tag:'tag',keyword:'客户关键词',verification:{runtime_sha256:hashes,policy_version:29}},contract:{workflow:'fixture'},playbook:{schema_version:1,content:'仅供Commander的方法'}};
 const activities=['one','two'].map(key=>({key,acceptance:[key+'独立验收标准'],budget:{max_duration_s:10,heartbeat_s:1},runtime:{phase:'source',protocol:'json-stdio-v1',entry:'unused'}}));
 run.contract.activities=structuredClone(activities);
 try{const runtime=await createRuntime({profile,run});for(const frozen of activities){
  // activity-runtime会按剩余时间缩短执行预算，不能冒充原冻结契约。
  const activity={...frozen,budget:{...frozen.budget,max_duration_s:6}}, {key}=activity;
  const identity={task_id:'task',run_id:'run',activity_key:key,action_id:key},input={run_tag:'tag'};
  const output=await runtime.executeActivity(activity,input,{identity,cwd:root,deadlineMs:Date.now()+10000});
  expect(output.outputs).toEqual({verified:42});expect(output.execution_stopped).toBe(true);
  expect((await runtime.inspectActivity(activity,input,{identity})).result.outputs).toEqual({verified:42});
 }
 const calls=fs.readFileSync(path.join(root,'calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse);expect(calls).toHaveLength(2);expect(calls[0]).not.toContain('resume');expect(calls[1]).toContain('resume');expect(calls[1]).toContain('same-thread');const envs=fs.readFileSync(path.join(root,'envs.jsonl'),'utf8').trim().split('\n').map(JSON.parse);expect(envs.map(e=>e.key)).toEqual(['one','two']);expect(JSON.parse(fs.readFileSync(envs[1].input,'utf8')).identity.activity_key).toBe('two');const fullInput=JSON.parse(fs.readFileSync(envs[1].input,'utf8'));expect(fullInput.context.verification.runtime_sha256).toEqual(hashes);const prompts=fs.readFileSync(path.join(root,'prompts.jsonl'),'utf8').trim().split('\n').map(JSON.parse);for(const prompt of prompts){expect(prompt).not.toContain('/frozen/program-316.mjs');expect(prompt).toContain('客户关键词');expect(prompt).toContain('runtime_sha256_not_inlined');}expect(prompts[1]).toContain(envs[1].input);
 for(let index=0;index<activities.length;index++){
  const current=activities[index],other=activities[1-index];
  expect(JSON.parse(fs.readFileSync(envs[index].input,'utf8')).activity_contract).toEqual(current);
  expect(prompts[index]).toContain(JSON.stringify(current));
  expect(prompts[index]).not.toContain(other.acceptance[0]);
  expect(prompts[index]).not.toContain(run.playbook.content);
  expect(prompts[index]).toContain('Activity Contract优先于Skill');
  const directory=path.join(root,'control','run','checks');
  const checks=fs.readdirSync(directory).map(file=>JSON.parse(fs.readFileSync(path.join(directory,file),'utf8')).request).filter(check=>check.activity===current.key);
  expect(checks.length).toBeGreaterThanOrEqual(2);
  for(const check of checks)expect(check.activity_contract).toEqual(current);
 }
 }finally{fs.rmSync(root,{recursive:true,force:true});}
},20000);

test('独立检查失败保留当时原件和nonce，过期身份仍拒绝',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'commander-readback-rejected-'));fs.chmodSync(root,0o700);
 const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 fs.writeFileSync(path.join(root,'check.cjs'),`let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const r=JSON.parse(s);console.log(JSON.stringify({identity:Object.fromEntries(['task_id','run_id','run_tag','workflow','activity','attempt'].map(k=>[k,r[k]])),nonce:r.nonce,outcome:'passed',checks:r.checks.map(id=>({id,status:'failed',evidence:[{source:'native-account-evidence.json',observation:{account_matches:true,age_s:202,max_age_s:120}}]})),output:{}}));});`);
 fs.writeFileSync(path.join(root,'skill.txt'),'当前活动');fs.writeFileSync(path.join(root,'tools.txt'),'冻结工具');
 const checker={command:process.execPath,command_sha256:sha(process.execPath),entry:'check.cjs',start_checks:['native_account_identity'],required_checks:['native_account_identity']};
 const profile={cwd:root,files:Object.fromEntries(['skill.txt','tools.txt','check.cjs'].map(file=>[file,sha(path.join(root,file))])),skill_runtime:{control_dir:'control',tools:'tools.txt',codex:{command:process.execPath,command_sha256:sha(process.execPath)},activities:{collect:{skill:'skill.txt',checker}}}};
 try{
  const runtime=await createRuntime({profile,run:{task_id:'task',run_id:'run',input:{run_tag:'tag'},contract:{workflow:'101'}}});
  await expect(runtime.checkActivity({key:'collect'},null,{phase:'start',input:{run_tag:'tag'}})).rejects.toThrow('skill_readback_unconfirmed');
  const checks=path.join(root,'control','run','checks');const files=fs.readdirSync(checks);expect(files).toHaveLength(1);
  const saved=JSON.parse(fs.readFileSync(path.join(checks,files[0]),'utf8'));
  expect(saved.status).toBe('rejected');expect(saved.reason).toBe('skill_readback_unconfirmed');
  expect(saved.request.phase).toBe('start');expect(saved.request.checks).toEqual(['native_account_identity']);
  expect(saved.observed.nonce).toBe(saved.request.nonce);expect(files[0]).toBe(saved.request.nonce+'.json');
  expect(saved.observed.checks[0]).toEqual({id:'native_account_identity',status:'failed',evidence:[{source:'native-account-evidence.json',observation:{account_matches:true,age_s:202,max_age_s:120}}]});
  expect(saved.verified).toBeUndefined();expect(saved.env).toBeUndefined();
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
