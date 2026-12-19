import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {test,onTestFinished} from 'vitest';
import {spawn} from 'node:child_process';
import {appServerFixture} from '../../../scripts/commander-workflow/__tests__/app-server-fixture.mjs';
import {runCodexWorkflowParent} from '../../../scripts/commander-workflow/codex-workflow-parent.mjs';
import {projectManagedBinding} from '../../../scripts/commander-workflow/managed-resource-binding.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
test('无关工作流从同一受管源取得归属本单的资源；拒绝换身份、换源、伪造及私有资料', async ()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'managed-resource-')));
  onTestFinished(()=>fs.rmSync(root,{recursive:true,force:true}));
  function save(file,record) {
    const bytes=JSON.stringify(record);
    fs.writeFileSync(file,bytes,{mode:0o600});
    return {path:file,sha256:digest(bytes)};
  }
  const tenant=randomUUID(), key='shared_device';
  const ctx={tenant_id:tenant,company_id:'company',host:'office',profile:'fixture-profile',account:'member',serial:'S123',adb_serial:'127.0.0.1:15555',credentials:{token:'hidden'}};
  const endpoint=save(path.join(root,'adb.json'),{endpoint:'tcp:127.0.0.1:5045'});
  Object.assign(ctx,{adb_host_config:endpoint.path,adb_host_config_sha256:endpoint.sha256});
  const source={schema:'leadgen-host-config/v1',machine_id:'machine',bindings:{[key]:{context:ctx,authorization_intent:'never-expose'}}};
  const ref=save(path.join(root,'source.json'),source);
  const config={machine_id:'machine',managed_resource_source:ref,bundle_root:path.join(root,'bundles'),state_root:path.join(root,'runs')};
  fs.mkdirSync(config.state_root); fs.mkdirSync(config.bundle_root);
  const job={task_id:randomUUID(),run_id:randomUUID(),machine_id:'machine',input:{binding_key:key},managed_binding:{key,tenant_id:tenant}};
  for (const workflow of ['check-inventory','audit-metadata']) {
    const assignment=projectManagedBinding({...job,release:{target:'machine/'+workflow}},config);
    assert.deepEqual(assignment.device_binding,{device_name:'S123',adb_serial:'127.0.0.1:15555',adb_port:5045});
    const sourceDir=path.join(root,workflow),runDir=path.join(config.state_root,workflow),home=path.join(root,workflow+'-auth');
    for(const dir of [sourceDir,runDir,home])fs.mkdirSync(dir,{mode:0o700});
    fs.writeFileSync(path.join(home,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'fixture'}),{mode:0o600});
    const skill=workflow+' 工作流，读取本次资源并交接。';
    fs.writeFileSync(path.join(sourceDir,'SKILL.md'),skill);
    const child=appServerFixture(`
      const input=JSON.parse(fs.readFileSync('../frozen/workflow-run-input.json'));
      fs.writeFileSync('seen.json',JSON.stringify({resources:input.resources,skill:fs.readFileSync('../frozen/SKILL.md','utf8')}));
      finishTurn();
    `);
    await runCodexWorkflowParent({codex:{command:process.execPath,command_sha256:digest(fs.readFileSync(process.execPath))},
      codexAuth:{mode:'api-only',home},sourceDir,runDir,taskId:job.task_id,runId:job.run_id,workflowSkill:{path:'SKILL.md',sha256:digest(skill)},
      input:job.input,resources:assignment,deadlineMs:Date.now()+15000},{spawnProcess:(_command,_args,options)=>spawn(process.execPath,['-e',child],options)});
    const seen=JSON.parse(fs.readFileSync(path.join(runDir,'workflow-agent/workspace/seen.json')));
    assert.deepEqual(seen,{resources:assignment,skill});
    assert.equal(assignment.account,ctx.account);
    assert.equal(assignment.profile,ctx.profile);
    assert.equal(assignment.run_id,job.run_id);
    assert.doesNotMatch(JSON.stringify(assignment),/credentials|hidden|never-expose|source.json/);
  }
  assert.equal(projectManagedBinding({...job,managed_binding:undefined},config),undefined);
  assert.throws(()=>projectManagedBinding({...job,managed_binding:{key,tenant_id:randomUUID()}},config));
  assert.throws(()=>projectManagedBinding({...job,machine_id:'other'},config));
  assert.throws(()=>projectManagedBinding(job,{...config,managed_resource_source:{...ref,sha256:'0'.repeat(64)}}));
  const injected=save(path.join(config.state_root,'injected.json'),source);
  assert.throws(()=>projectManagedBinding(job,{...config,managed_resource_source:injected}));
  fs.writeFileSync(endpoint.path,'{}');
  assert.throws(()=>projectManagedBinding(job,config));
});
