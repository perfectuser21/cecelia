import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cli=fileURLToPath(new URL('../capability-cli.mjs',import.meta.url));
const sha=x=>createHash('sha256').update(x).digest('hex');
const name='sample.rows';
const base='import json,sys\nx=json.load(sys.stdin)["x"]\nprint(json.dumps({"n":len(x)}))';
const updated=base.replace('len(x)','len(x or [])');
function fixture(t) {
  const parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'capabilities-')));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,'catalog'),store=path.join(parent,'store');
  fs.mkdirSync(path.join(root,name),{recursive:true});
  fs.mkdirSync(store);
  const catalog=JSON.stringify({schema:1,capabilities:{[name]:{sha256:sha(base),tests:[
    {input:{x:[1,2]},expected:{n:2}},{input:{x:[]},expected:{n:0}},{input:{},error:true}
  ]}}});
  fs.writeFileSync(path.join(root,'catalog.json'),catalog);
  fs.writeFileSync(path.join(root,name,'main.py'),base);
  return function setup(scope='one',overrides={}) {
    const workspace=fs.mkdtempSync(path.join(parent,'run-')),context=workspace+'.json';
    fs.writeFileSync(context,JSON.stringify({workspace,root,store,scope,digest:sha(catalog),
      allowed:[name],deadlineMs:Date.now()+60000,runId:randomUUID(),...overrides}));
    function call(op,source=updated,input={x:null}) {
      fs.writeFileSync(path.join(workspace,'proposal.py'),source);
      fs.writeFileSync(path.join(workspace,'in.json'),JSON.stringify(input));
      const args=op==='run'?['in.json']:op==='propose'?['proposal.py','in.json']:op==='accept'?[sha(source),'in.json']:[];
      const proc=spawnSync(process.execPath,[cli,op,name,...args],{cwd:workspace,
        env:{CECELIA_CAPABILITY_CONTEXT:context},encoding:'utf8',timeout:15000});
      assert.ok(proc.stdout,proc.stderr);
      return JSON.parse(proc.stdout);
    }
    return {call,workspace,root};
  };
}
test('拒绝坏候选，独立回归后跨单复用，隔离作用域与已开始的运行',t=>{
  const setup=fixture(t),a=setup(),b=setup();
  assert.equal(b.call('show').version,sha(base));
  assert.equal(a.call('run').repairable,true);
  assert.equal(a.call('propose','def invalid(').repairable,true);
  assert.equal(a.call('propose','print(\'{"n":0}\')').ok,false);
  assert.equal(a.call('show').version,sha(base));
  const fixed=a.call('propose');
  assert.equal(fixed.ok,true,JSON.stringify(fixed));
  assert.equal(fixed.previous,sha(base));
  assert.deepEqual(a.call('run').result,{n:0});
  assert.equal(b.call('show').version,sha(base));
  assert.equal(fixed.pending,true);
  assert.equal(setup().call('show').version,sha(base));
  assert.equal(a.call('accept',updated,{x:[]}).ok,false);
  assert.equal(a.call('accept',updated+' ').ok,false);
  assert.equal(a.call('accept').ok,true);
  assert.equal(setup().call('run').version,sha(updated));
  assert.equal(setup('other').call('show').version,sha(base));
  assert.equal(b.call('propose',updated+'\n').ok,false);
  const log=fs.readFileSync(path.join(a.workspace,'evidence/capabilities.jsonl'),'utf8');
  assert.ok(log.includes(sha(updated))&&!log.includes('len(x')&&!log.includes('"x"'));
});
test('拒绝未声明、超时、漂移与文件访问，不消耗模型',t=>{
  const setup=fixture(t);
  for(const config of [{allowed:[]},{deadlineMs:1},{digest:'0'.repeat(64)}])
    assert.equal(setup('one',config).call('show').ok,false);
  const a=setup();
  assert.equal(a.call('propose','open("/etc/hosts")\n'+updated).ok,false);
  assert.equal(a.call('show').version,sha(base));
  fs.appendFileSync(path.join(a.root,name,'main.py'),' ');
  assert.equal(setup().call('run').ok,false);
});

test('再次修复仍以原版为基准，推广后旧单不得覆盖，回退也要先独立验证',t=>{
  const setup=fixture(t),a=setup(),b=setup(),second=updated+'\n';
  assert.ok(b.call('propose').pending);
  assert.ok(a.call('propose').pending);
  assert.ok(a.call('propose',second).pending);
  assert.equal(a.call('accept').ok,false);
  assert.ok(a.call('accept',second).ok);
  assert.equal(b.call('accept').ok,false);
  const c=setup();
  assert.equal(c.call('show').version,sha(second));
  assert.ok(c.call('propose',base,{x:[]}).pending);
  assert.equal(setup().call('show').version,sha(second));
  assert.ok(c.call('accept',base,{x:[]}).ok);
  assert.equal(setup().call('show').version,sha(base));
});

test('稳定路径十次只运行已固定脚本，不触发模型或修复，证据不含业务输入',t=>{
  const setup=fixture(t),a=setup(),start=Date.now();
  for(let i=0;i<10;i++){
    const r=a.call('run',updated,{x:['private-content',i]});
    assert.deepEqual(r.result,{n:2});
    assert.equal(r.version,sha(base));
    assert.equal(r.pending,false);
  }
  const events=fs.readFileSync(path.join(a.workspace,'evidence/capabilities.jsonl'),'utf8');
  assert.ok(!events.includes('private-content'));
  assert.deepEqual(events.trim().split('\n').map(line=>JSON.parse(line).op),Array(10).fill('run'));
  assert.ok(Date.now()-start<30000);
});
