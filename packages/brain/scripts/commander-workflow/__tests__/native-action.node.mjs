import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {fixture,nativeFixture} from './app-server-fixture.mjs';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';

const execute=promisify(execFile);
const script=`
  require('node:fs').appendFileSync('effects',process.argv[2]);
  if(process.argv[2]==='sensitive-argument'){
    process.stdout.write('private-output');
    process.stderr.write('private-error '+__filename);
    process.exit(42);
  }
  if(process.argv[2]==='x')process.kill(process.pid,'SIGKILL');
`;

test('主 Agent 写两步后中断，子进程从头执行五步时复用前两张回执',async t=>{
  const launch=fixture(t);
  launch.activityKeys=['collect'];
  launch.agentSelection={
    workflow:'sample',agent:'general',activities:{},catalog_sha256:'5'.repeat(64),
    agents:{general:{model:'lead',default_subagent_model:'child',max_threads:4,instructions:'通用档案'}},
  };
  const steps=count=>`
    const fs=require('node:fs'),{execFileSync}=require('node:child_process');
    for(let i=1;i<=${count};i++){
      const output=execFileSync(process.execPath,[process.env.CECELIA_NATIVE_ACTION_CLI,'step.'+i,'write.cjs',String(i)]);
      fs.appendFileSync('attempts',output);
    }
  `;
  const native=nativeFixture(`
    const {execFileSync}=require('node:child_process');
    if(!fs.existsSync('attempts')){
      fs.writeFileSync('write.cjs',${JSON.stringify(script)});
      { ${steps(2)} }
      process.exit(1);
    }
    execFileSync(process.execPath,['-e',${JSON.stringify(steps(5))}]);
    finishTurn();
  `);
  await runCodexWorkflowParent(launch,native);
  assert.equal(native.invocations.length,2);
  const {cwd}=native.invocations[0].options;
  for(const file of ['goal.json','../roles/wf_role_0.toml']){
    const instructions=fs.readFileSync(path.join(cwd,file),'utf8');
    assert.match(instructions,/CECELIA_NATIVE_ACTION_CLI/);
    assert.match(instructions,/diagnostic\.json/);
    assert.match(instructions,/native_action_unclaimed_require_in_esm/);
    assert.match(instructions,/同目录.*同解释器.*无副作用/);
  }
  assert.equal(fs.readFileSync(path.join(cwd,'effects'),'utf8'),'12345');
  const attempts=fs.readFileSync(path.join(cwd,'attempts'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(attempts.map(a=>a.replayed),[false,false,true,true,false,false,false]);
  assert.deepEqual(attempts.slice(0,2).map(a=>a.receipt),attempts.slice(2,4).map(a=>a.receipt));
});

async function session(t){
  const launch=fixture(t),native=nativeFixture('finishTurn();');
  await runCodexWorkflowParent(launch,native);
  const {cwd,env}=native.invocations[0].options;
  fs.writeFileSync(path.join(cwd,'write.cjs'),script);
  const run=async(key,value,scope=env,file='write.cjs')=>{
    const {stdout}=await execute(process.execPath,[env.CECELIA_NATIVE_ACTION_CLI,key,file,value],{cwd,env:scope});
    return JSON.parse(stdout);
  };
  const read=async()=>{
    const {stdout}=await execute(process.execPath,['-e',"process.stdout.write(require('node:fs').readFileSync('effects'))"],{cwd,env});
    return stdout;
  };
  return {cwd,env,run,read,launch};
}

test('同键并发只写一次，独立任务和新键各自执行，直接读始终返回现场',async t=>{
  const a=await session(t),b=await session(t);
  const calls=await Promise.allSettled(Array.from({length:6},()=>a.run('step','1')));
  const successes=calls.filter(c=>c.status==='fulfilled').map(c=>c.value);
  assert.equal(successes.filter(c=>!c.replayed).length,1);
  for(const call of calls)if(call.status==='rejected')assert.match(call.reason.stderr,/native_action_pending/);
  assert.equal(await a.read(),'1');
  assert.equal((await a.run('step','1')).replayed,true);
  assert.equal((await a.run('next','1')).replayed,false);
  assert.equal(await a.read(),'11');
  await assert.rejects(b.run('step','1',a.env),/native_action_scope/);
  const other=await b.run('step','1');
  assert.equal(other.replayed,false);
  assert.equal(other.receipt.protocol,'native-action/v1');
  assert.equal(other.receipt.status,'succeeded');
  assert.equal(other.receipt.exit_code,0);
  assert.equal(other.receipt.task_id,b.launch.taskId);
  assert.equal(other.receipt.run_id,b.launch.runId);
  assert.equal(await b.read(),'1');
});

test('同键参数或脚本变更、成功回执损坏和写后崩溃均不得重放',async t=>{
  const {cwd,run,read}=await session(t);
  await run('step','1');
  await assert.rejects(run('step','2'),/native_action_conflict/);
  const file=path.join(cwd,'write.cjs');
  fs.appendFileSync(file,'\n');
  await assert.rejects(run('step','1'),/native_action_conflict/);
  fs.writeFileSync(file,script);
  const [directory]=fs.readdirSync(cwd).filter(name=>name.startsWith('.native-action-'));
  fs.writeFileSync(path.join(cwd,directory,'receipt.json'),'{}');
  await assert.rejects(run('step','1'),/native_action_pending/);
  await assert.rejects(run('crash','x'),/native_action_pending/);
  await assert.rejects(run('crash','x'),/native_action_pending/);
  assert.equal(await read(),'1x');
});

for(const [value,diagnostic] of [
  ['sensitive-argument',{kind:'exit',exit_code:42}],
  ['x',{kind:'signal',signal:'SIGKILL'}],
]){
  test(`动作失败只披露脱敏诊断且同键不重放（${diagnostic.kind}）`,async t=>{
    const {cwd,run,read}=await session(t);
    await assert.rejects(run('step',value),{
      code:1,stdout:'',stderr:'native_action_pending '+JSON.stringify(diagnostic)+'\n',
    });
    const directory=path.join(cwd,fs.readdirSync(cwd).find(name=>name.startsWith('.native-action-')));
    const file=path.join(directory,'diagnostic.json');
    assert.equal(fs.statSync(file).mode&0o077,0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),diagnostic);
    assert.ok(fs.existsSync(path.join(directory,'claim.json')));
    assert.ok(!fs.existsSync(path.join(directory,'receipt.json')));
    fs.writeFileSync(file,'{"status":"succeeded","exit_code":0}');
    await assert.rejects(run('step',value),{code:1,stdout:'',stderr:'native_action_pending\n'});
    assert.equal(await read(),value);
  });
}

for(const bom of ['', '\uFEFF'])
test(`上层包指定 ESM（${bom?'含':'不含'} UTF-8 BOM）时，首句 require 在认领前停止，修为 cjs 后原键只执行一次`,async t=>{
  const {cwd,run,read}=await session(t);
  fs.writeFileSync(path.resolve(cwd,'../package.json'),bom+'{"type":"module"}');
  const code="#!/usr/bin/env node\n/* 注释 */ 'use strict'; const fs = require('node:fs');\n"+script;
  for(const file of ['central-acquire.js','central-acquire.mjs']){
    fs.writeFileSync(path.join(cwd,file),code);
    await assert.rejects(run('central.acquire','private',undefined,file),{
      code:1,stdout:'',stderr:'native_action_unclaimed_require_in_esm\n'
    });
    assert.equal(fs.readFileSync(path.join(cwd,file),'utf8'),code);
    assert.equal(fs.readdirSync(cwd).some(name=>name.startsWith('.native-action-')),false);
    assert.equal(fs.existsSync(path.join(cwd,'effects')),false);
  }
  fs.renameSync(path.join(cwd,'central-acquire.js'),path.join(cwd,'fixed.cjs'));
  for(const replayed of [false,true])
    assert.equal((await run('central.acquire','private',undefined,'fixed.cjs')).replayed,replayed);
  await assert.rejects(run('central.acquire','private',undefined,'central-acquire.mjs'),{stderr:'native_action_conflict\n'});
  assert.equal(await read(),'private');
});

test('模块环境变化时优先读旧成功和旧未决，不得给出未认领诊断',async t=>{
  const {cwd,run,read}=await session(t);
  fs.writeFileSync(path.join(cwd,'package.json'),'{"type":"commonjs"}');
  fs.writeFileSync(path.join(cwd,'action.js'),script);
  const call=value=>run(value,value,undefined,'action.js');
  assert.equal((await call('a')).replayed,false);
  await assert.rejects(call('x'),/native_action_pending/);
  fs.writeFileSync(path.join(cwd,'package.json'),'{"type":"module"}');
  assert.equal((await call('a')).replayed,true);
  await assert.rejects(call('x'),{stderr:'native_action_pending\n'});
  await assert.rejects(call('new'),{stderr:'native_action_unclaimed_require_in_esm\n'});
  assert.equal(await read(),'ax');
});

test('模块预检查不干扰局部 require、最近包边界和其他解释器',async t=>{
  const {cwd,run,read}=await session(t);
  fs.writeFileSync(path.join(cwd,'package.json'),'{"type":"module"}');
  fs.mkdirSync(path.join(cwd,'nested'));
  fs.writeFileSync(path.join(cwd,'nested/package.json'),'{"type":"commonjs"}');
  const scripts={
    'nested/legacy.js':script,
    'modern.js':"import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);"+script,
    'local.mjs':"const fs=require('fs'); function require(){return 1} if(fs!==1)throw Error()",
    'module.mjs':"import fs from 'node:fs'; fs.appendFileSync('effects','m')",
    'shell.sh':"printf s >> effects",
    'simple.py':"open('effects','a').write('p')"
  };
  for(const [file,code] of Object.entries(scripts)){
    fs.writeFileSync(path.join(cwd,file),code);
    assert.equal((await run(file.replace('/','.'),'a',undefined,file)).replayed,false);
  }
  assert.equal(await read(),'aamsp');
});
