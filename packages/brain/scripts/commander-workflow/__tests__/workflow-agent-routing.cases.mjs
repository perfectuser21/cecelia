import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {expect,test} from 'vitest';

export function registerRoutingCases(fixture){
 test.each([
 ['production','订阅','subscription','订阅'],
 ['production','自动','api-only','API'],
 ['staging','自动','subscription','订阅'],
 ['staging','API','api-only','API'],
])('从 Notion %s %s 的接单回执准备本机工作目录并投影本次运行',async(environment,choice,expected,label)=>{
 const {dispatchNotionFoundation}=await import('../../../src/notion-foundation-dispatch.js');
 const {ENGLISH_TASKS_DB}=await import('../../../src/notion-leadgen-dispatch.js');
 const {buildTaskRunNotionBodyBlock}=await import('../../../src/notion-push-sync.js');
 const {config,prepare,workflow}=fixture();
 const scope={source_database_id:ENGLISH_TASKS_DB,source_tenant_id:'team',tenant_id:'tenant',
  machine_id:config.machine_id,repo:'test/sample',environment};
 const release={target:config.machine_id+'/'+workflow,environment,workflow_id:randomUUID(),release_id:randomUUID(),
  runtime:{profile_ref:{repo:scope.repo},input_schema:{properties:{}}}};
 const receipt=await dispatchNotionFoundation({query:async()=>({rows:[release]})},{
  key:workflow,pageId:randomUUID(),title:'派单',body:'{}',sourceDatabaseId:ENGLISH_TASKS_DB,
  sourceTenantId:'team',scopesJson:JSON.stringify([scope]),modeProperty:{select:{name:choice}},
 },{
  createTask:async(_pool,input,{notionFoundation:route})=>{
   expect(input.release_id).toBe(release.release_id);
   return {task:{id:randomUUID(),payload:{execution_mode:route.executionMode,resolved_auth_mode:route.resolvedAuthMode}}};
  },
 });
 const route={resolved_auth_mode:receipt.resolved_auth_mode};
 const home=path.join(config.bundle_root,'subscriber');
 if(expected==='subscription'){
  expect(()=>prepare(undefined,{},route)).toThrow('foundation_worker_auth_profile_missing');
 }
 fs.mkdirSync(home);
 config.codex_auth_profiles={subscription:{mode:'subscription',home}};
 const {profile,run}=prepare(undefined,{},route);
 expect(profile.codex_auth.mode).toBe(expected);
 expect(profile.commander.codexHome).toBe(expected==='subscription'?home:config.codex_auth.home);
 const block=buildTaskRunNotionBodyBlock({run_id:run.run_id,context:{...receipt,codex_auth:profile.codex_auth}});
 const text=JSON.stringify(block);
 expect(text).toContain('执行方式：'+choice+' → '+label);
 expect(text).not.toContain(config.bundle_root);
});
}
