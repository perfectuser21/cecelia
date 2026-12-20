import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {test,onTestFinished} from 'vitest';
import {loadResourceAdapter} from '../../../scripts/commander-workflow/resource-adapter.mjs';

function fixture(){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'adapter-')));
  onTestFinished(()=>fs.rmSync(root,{recursive:true,force:true}));
  const config={state_root:path.join(root,'runs'),bundle_root:path.join(root,'bundles')};
  for(const dir of Object.values(config))fs.mkdirSync(dir);
  function save(source,dir=root){
    const file=path.join(dir,'adapter.py');
    fs.writeFileSync(file,source,{mode:0o600});
    return {path:file,sha256:createHash('sha256').update(source).digest('hex')};
  }
  return {config,save,load:source=>loadResourceAdapter(save(source),config)};
}

test('仅执行校验过的私有宿主文件，拒绝运行目录、包目录、链接和篡改',()=>{
  const {save,config}=fixture();
  const reject=ref=>assert.throws(()=>loadResourceAdapter(ref,config),/^Error: foundation_resource_adapter_invalid$/);
  for(const dir of Object.values(config))reject(save('pass',dir));
  const ref=save('pass');
  reject({...ref,path:'adapter.py'});
  const link=ref.path+'.link';
  fs.symlinkSync(ref.path,link);
  reject({...ref,path:link});
  fs.chmodSync(ref.path,0o644);
  reject(ref);
  fs.chmodSync(ref.path,0o600);
  fs.linkSync(ref.path,ref.path+'.hard');
  reject(ref);
  fs.unlinkSync(ref.path+'.hard');
  save('changed');
  reject(ref);
});

test('执行已校验的源码快照，只传一行输入和隔离环境',async()=>{
  const {save,load}=fixture();
  const run=load(`import json, os, sys
assert sys.flags.isolated and sys.flags.no_site
assert 'VITEST' not in os.environ
line, = sys.stdin.readlines()
data=json.loads(line)
assert data['home']==os.environ['HOME']
print(json.dumps({'status': data['status']}))`);
  save('raise RuntimeError()');
  for(const status of ['held','absent','renewed','review'])
    assert.equal(await run({status,home:os.userInfo().homedir}),status);
});

test('不接受重复字段、多行、额外字段、未知状态、超限、失败或错误详情',async()=>{
  const {load}=fixture();
  for(const source of [
    'print(\'{"status":"absent","status":"held"}\')',
    'print(\'{"status":"held"}\');print()',
    'print(\'{"status":"held","info":"secret"}\')',
    'print(\'{"status":"other"}\')',
    'print(" "*65536+\'{"status":"held"}\')',
    'print(\'{"status":"held"}\');raise RuntimeError("secret")',
  ])await assert.rejects(load(source)({}),/^Error: foundation_resource_adapter_failed$/);
});

test('取消和三秒超时均强制终止挂起的适配器',async()=>{
  const run=fixture().load('import time;time.sleep(30)');
  const controller=new AbortController();
  const pending=run({},controller.signal);
  controller.abort();
  await assert.rejects(pending,/foundation_resource_adapter_failed/);
  await assert.rejects(run({},controller.signal),/foundation_resource_adapter_failed/);
  await assert.rejects(run({}),/foundation_resource_adapter_failed/);
},6000);
