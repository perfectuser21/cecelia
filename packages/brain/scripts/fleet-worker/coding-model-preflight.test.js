import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('启动前要求匹配且受信的失败阻断 Hook', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coding-hook-preflight-')));
  try {
    const hook = join(root, 'coding-model-policy.cjs');
    writeFileSync(hook, readFileSync(fileURLToPath(new URL('./coding-model-policy.cjs', import.meta.url))));
    const matcher = '^(Agent|spawn_agent|collaborationspawn_agent)$';
    const command = `${process.execPath} ${hook}`;
    const config = { hooks: { PreToolUse: [{ matcher, hooks: [{ type: 'command', command, onFailure: 'block' }] }] } };
    writeFileSync(join(root, 'hooks.json'), JSON.stringify(config));
    const cli = join(root, 'codex');
    writeFileSync(cli, `#!${process.execPath}\nconst rl=require('node:readline').createInterface({input:process.stdin});\nrl.on('line',line=>{const q=JSON.parse(line);if(q.method===process.env.OMIT)return process.exit(0);if(q.method==='model/list'&&q.params.limit===100)return console.log(JSON.stringify({id:q.id,result:JSON.parse(process.env.CATALOG)}));console.log(JSON.stringify(q.id===1?{id:1,result:{}}:{id:2,result:{data:[{hooks:[{eventName:'preToolUse',source:'user',sourcePath:${JSON.stringify(join(root,'hooks.json'))},matcher:${JSON.stringify(matcher)},handlerType:'command',enabled:true,async:false,trustStatus:process.env.TEST_TRUST,command:${JSON.stringify(command)}}]}]}}));});\n`, { mode: 0o700 });
    const runner = readFileSync(fileURLToPath(new URL('../codex-bridge/coding-skill.sh', import.meta.url)), 'utf8');
    const start = runner.indexOf('require_managed_model_hook() {');
    const end = runner.indexOf('\nprepare_coding_skill() (', start);
    let fn = runner.slice(start, end);
    fn = fn.replace(/const match = .*\.exec\(candidates\[0\]\.command\);/, `const match = candidates[0].command === ${JSON.stringify(command)} ? [null, ${JSON.stringify(hook)}] : null;`)
      .replace('stat.uid !== 0 || stat.mode & 0o022', '![0, process.getuid()].includes(stat.uid)');
    const harness = join(root, 'check-hook.sh');
    writeFileSync(harness, `${fn}\nrequire_managed_model_hook\n`);
    const model='gpt-6.2-sol', entry={id:model,model,hidden:false,supportedReasoningEfforts:[{reasoningEffort:'high'}]};
    const run = (trust,data=[entry],nextCursor=null,OMIT="",tier="") => spawnSync('/bin/bash', [harness], {
      env: { ...process.env, CODEX_BIN: cli, CODEX_HOME: root, PROJECT_ROOT: root, SCRIPT_DIR:dirname(filename), POTETO_SERVICE_TIER:tier, TEST_TRUST: trust, OMIT, CODEX_MODEL:model, CODEX_REASONING_EFFORT:"high", CATALOG:JSON.stringify({data,nextCursor}) }, encoding: 'utf8', timeout: 15000,
    });
    expect(run('trusted').status).toBe(0);
    const fast={id:'priority',name:'Fast'};
    const check=t => run('trusted',[{...entry,serviceTiers:t}],null,'','fast').status;
    expect(check([fast])).toBe(0);
    for(const list of [undefined,[],[fast,fast],[{...fast,name:'Ultrafast'}],[{...fast,id:'fast'}]])expect(check(list)).toBe(1);
    expect(run('trusted',[entry],null,'','priority').status).toBe(1);
    for(const data of [[],[entry,entry],[{...entry,hidden:true}],[{...entry,id:'gpt-6-astra'}],[{...entry,model:'gpt-6.1-terra'}],[{...entry,supportedReasoningEfforts:[]}]])
      expect(run('trusted',data).status).toBe(1);
    expect(run('trusted',[entry],'more').status).toBe(1);
    for(const method of ['hooks/list','model/list'])expect(run('trusted',[entry],null,method).status).toBe(1);
    expect(run('untrusted').status).toBe(1);
    writeFileSync(hook,'changed');
    expect(run('trusted').status).toBe(1);
    writeFileSync(hook, readFileSync(fileURLToPath(new URL('./coding-model-policy.cjs', import.meta.url))));
    config.hooks.PreToolUse[0].hooks[0].onFailure = 'ignore';
    writeFileSync(join(root, 'hooks.json'), JSON.stringify(config));
    expect(run('trusted').status).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

import Module, { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fixture } from './coding-poteto.fixture.js';
const filename=fileURLToPath(new URL('./coding-poteto.cjs',import.meta.url));
const {codingModelSelection}=createRequire(import.meta.url)('./coding-http.cjs');

it.each(['gpt-6.1-sol','gpt-6.2-sol'])('新版宿主从服务端接收 %s 的全部受管档位',model=>{
  for(const effort of ['medium','high','xhigh'])
    expect(codingModelSelection({payload:{model,reasoning_effort:effort}},{})).toEqual({model,effort});
});
it.each(['现行','旧版'])('%s启动器将 Sol 强度与型号传给真实 Runner 和 hook 环境',async version=>{
  let launcher=createRequire(import.meta.url)(filename);
  if(version==='旧版'){
    const legacy=new Module(filename);
    legacy.filename=filename;legacy.paths=Module._nodeModulePaths(dirname(filename));
    legacy._compile(execFileSync('git',['show','ecbcd50c:packages/brain/scripts/fleet-worker/coding-poteto.cjs'],{encoding:'utf8'}),filename);
    launcher=legacy.exports;
  }
  await fixture(async({requestFile,options,getBinding,setBinding,modelOutput})=>{
    setBinding({...getBinding(),director_request:true,director_request_options:{},model:'gpt-6.2-sol',reasoning_effort:'high',coding_task_type:'review'});
    expect(await launcher.launchPoteto(requestFile,options)).toBe(1);
    expect(()=>readFileSync(modelOutput)).toThrow();
  });
  await fixture(async({requestFile,options,getBinding,setBinding,modelOutput,setModelSelection})=>{
    const model='gpt-6.2-sol',effort='high';
    const selected={model,reasoning_effort:effort,coding_task_type:'review'};
    setModelSelection(selected);
    setBinding({...getBinding(),...selected,director_request:true,director_request_options:{}});
    await launcher.launchPoteto(requestFile,options);
    const result=JSON.parse(readFileSync(modelOutput));
    expect(result).toMatchObject({model,effort});
    expect(result.args[result.args.indexOf('--model')+1]).toBe(model);
    expect(result.args).toContain('service_tier="default"');
    expect(result.tier).toBe('');
    expect(result.args).toContain('model_reasoning_effort="high"');
  });
  for(const tier of [undefined,'fast']){
    await fixture(async({requestFile,options,getBinding,setBinding,modelOutput,setModelSelection})=>{
      const model='gpt-6.3-astra',optionsGiven={model,...(tier&&{service_tier:tier})};
      const selected={...optionsGiven,reasoning_effort:'high',coding_task_type:'test'};
      setModelSelection(selected);
      setBinding({...getBinding(),...selected,director_request:true,director_request_options:optionsGiven});
      await launcher.launchPoteto(requestFile,options);
      const result=JSON.parse(readFileSync(modelOutput));
      expect(result).toMatchObject({model,effort:'high',tier:tier??''});
      expect(result.args[result.args.indexOf('--model')+1]).toBe(model);
      expect(result.args.filter(x=>x.startsWith('service_tier='))).toEqual([`service_tier="${tier??'default'}"`]);
    });
  }
},60000);
it('宿主拒绝未授权 Astra 与速度变更',()=>{
  const options={model:'gpt-6-astra',service_tier:'fast'};
  const payload={...options,director_request:true,director_request_options:options};
  expect(codingModelSelection({payload},{})).toEqual({...options,effort:'medium'});
  for(const patch of [{director_request:false},{director_request_options:{}},{service_tier:undefined},
    {service_tier:'priority'},{service_tier:null},{service_tier:'ultrafast'},{model:'gpt-6.2-astra'}])
    expect(()=>codingModelSelection({payload:{...payload,...patch}},{})).toThrow('poteto_model_selection_invalid');
});
