import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const source='import json,sys\nprint(json.dumps(json.load(sys.stdin)))';
const marker='<!-- shared-capabilities -->\n```json\n{"shared_capabilities":["data.normalize"]}\n```';
function declare(launch,ref,body=marker) {
  fs.writeFileSync(path.join(launch.sourceDir,ref.path),body);
  ref.sha256=sha(body);
}

function configure(t,launch) {
  const root=path.join(launch.sourceDir,'catalog'),store=path.join(launch.sourceDir,'store');
  const catalog=JSON.stringify({schema:1,capabilities:{'data.normalize':{sha256:sha(source),
    tests:[{input:{},expected:{}},{input:{n:1},expected:{n:1}}]}}});
  fs.mkdirSync(path.join(root,'data.normalize'),{recursive:true});
  fs.mkdirSync(store);
  fs.writeFileSync(path.join(root,'catalog.json'),catalog);
  fs.writeFileSync(path.join(root,'data.normalize','main.py'),source);
  const config={ROOT:root,STORE:store,DIGEST:sha(catalog),SCOPE:'trusted',TENANT:'tenant-a'};
  for(const [key,value] of Object.entries(config)){
    const name='CECELIA_CAPABILITY_'+key,old=process.env[name];
    process.env[name]=value;
    t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old;});
  }
  return {root,store,digest:config.DIGEST};
}

export function capabilityTests(fixture,nativeFixture){
  test('冻结声明为父子启用同一运行上下文，任务输入和附属文件不能扩权',async t=>{
    const launch=fixture(t),config=configure(t,launch);
    declare(launch,launch.workflowSkill);
    declare(launch,launch.supportFiles[0],marker.replace('data.normalize','extra.method'));
    launch.input={shared_capabilities:['extra.method'],tenant_id:'other'};
    launch.activityKeys=['collect'];
    launch.agentSelection={workflow:'sample',agent:'general',activities:{},catalog_sha256:'5'.repeat(64),
      agents:{general:{model:'lead',default_subagent_model:'child',max_threads:4,instructions:'通用档案'}}};
    const native=nativeFixture(`
      fs.writeFileSync('prompt.txt',goal.objective);
      fs.copyFileSync(process.env.CECELIA_CAPABILITY_CONTEXT,'observed.json');
      fs.copyFileSync('evidence/capabilities.jsonl','before.jsonl');
      const cli=process.env.CECELIA_CAPABILITY_CLI;
      const output=require('node:child_process').execFileSync(process.execPath,[cli,'show','data.normalize']);
      fs.writeFileSync('show.json',output);
      finishTurn();
    `);
    await runCodexWorkflowParent(launch,native);
    const {env,cwd}=native.invocations[0].options;
    assert.equal(env.CECELIA_CAPABILITY_CLI,fileURLToPath(new URL('../capability-cli.mjs',import.meta.url)));
    assert.equal(env.CECELIA_CAPABILITY_SCOPE,undefined);
    assert.equal(fs.statSync(env.CECELIA_CAPABILITY_CONTEXT).mode&0o777,0o400);
    const pinned=JSON.parse(fs.readFileSync(path.join(cwd,'before.jsonl')));
    assert.equal(pinned.version,sha(source));
    assert.equal(pinned.id,'data.normalize');
    assert.equal(pinned.ok,true);
    assert.equal(pinned.source,undefined);
    const show=JSON.parse(fs.readFileSync(path.join(cwd,'show.json')));
    assert.equal(show.ok,true);
    assert.equal(show.version,sha(source));
    assert.equal(show.source,source);
    const observed=JSON.parse(fs.readFileSync(path.join(cwd,'observed.json')));
    assert.deepEqual(observed,{...config,workspace:cwd,deadlineMs:launch.deadlineMs,runId:launch.runId,
      scope:sha(JSON.stringify(['trusted','tenant-a'])),allowed:['data.normalize']});
    for(const file of ['prompt.txt','../roles/wf_role_0.toml']){
      const text=fs.readFileSync(path.join(cwd,file),'utf8');
      assert.match(text,/CECELIA_CAPABILITY_CLI.*run /);
      assert.match(text,/交集.*修复.*独立.*断点.*重放/s);
      assert.match(text,/propose 或后续 run 返回 pending:true.*未核实禁止接纳.*accept <id> <候选版本sha256> <相对输入.json>/s);
    }
  });
  test('目录摘要不匹配不启用 CLI，保留原本任务执行路径',async t=>{
    const launch=fixture(t);
    configure(t,launch);
    process.env.CECELIA_CAPABILITY_DIGEST='a'.repeat(64);
    declare(launch,launch.workflowSkill);
    const native=nativeFixture();
    await runCodexWorkflowParent(launch,native);
    assert.equal(native.invocations[0].options.env.CECELIA_CAPABILITY_CLI,undefined);
  });
  test('无顶层声明、声明损坏或缺宿主配置沿用原有路径',async t=>{
    const base=fixture(t);
    configure(t,base);
    for(const body of ['',marker+marker,marker.replace('data.normalize','../bad'),marker]){
      const launch=fixture(t);
      declare(launch,launch.workflowSkill,body);
      declare(launch,launch.supportFiles[0]);
      if(body===marker)delete process.env.CECELIA_CAPABILITY_SCOPE;
      const native=nativeFixture('fs.writeFileSync("prompt.txt",goal.objective);finishTurn();');
      await runCodexWorkflowParent(launch,native);
      const {env,cwd}=native.invocations[0].options;
      assert.equal(env.CECELIA_CAPABILITY_CONTEXT,undefined);
      assert.equal(env.CECELIA_CAPABILITY_CLI,undefined);
      assert.doesNotMatch(fs.readFileSync(path.join(cwd,'prompt.txt'),'utf8'),/CECELIA_CAPABILITY_CLI/);
    }
  });
}
