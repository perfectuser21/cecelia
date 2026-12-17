import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const worker=fileURLToPath(new URL('../../scripts/commander-workflow/foundation-worker.mjs',import.meta.url));
it('Worker 只读试算复用派单与本机档案，缺档不切换，不启动、不建目录、不泄露路径',()=>{
 const root=mkdtempSync(path.join(tmpdir(),'worker-preview-'));
 try {
  const file=path.join(root,'worker.json');
  const api={mode:'api-only',home:path.join(root,'api')};
  const subscription={mode:'subscription',home:path.join(root,'subscription')};
  const save=profiles=>writeFileSync(file,JSON.stringify({schema_version:1,machine_id:'preview',
   brain_url:'http://127.0.0.1:1',bundle_root:path.join(root,'bundle'),state_root:path.join(root,'state'),
   codex_auth:api,codex_auth_profiles:profiles,codex_command:process.execPath}),{mode:0o600});
  const preview=(env,name)=>spawnSync(process.execPath,[worker,'--config',file,'--preview-mode',env,name],
    {encoding:'utf8',timeout:8000});
  save({subscription});
  for(const [env,name,choice,resolved,line] of [
   ['production','订阅','subscription','subscription','订阅 → 订阅'],
   ['production','自动','auto','api-only','自动 → API'],
   ['staging','Auto','auto','subscription','自动 → 订阅'],
   ['staging','API','api-only','api-only','API → API'],
  ]){
   const r=preview(env,name);
   expect(r.status,r.stderr).toBe(0);
   expect(JSON.parse(r.stdout)).toEqual({execution_mode:choice,resolved_auth_mode:resolved,receipt:'执行方式：'+line});
   expect(r.stderr+r.stdout).not.toContain(root);
  }
  save(undefined);
  for(const [env,name] of [['production','Subscription'],['staging','自动'],['production','未知'],['other','API']]){
   const r=preview(env,name);
   expect(r.status).toBe(1);
   expect(r.stdout).toBe('');
   expect(r.stderr).not.toContain(root);
   if(name==='Subscription'||name==='自动')expect(r.stderr).toContain('foundation_worker_auth_profile_missing');
  }
  expect(readdirSync(root)).toEqual(['worker.json']);
 } finally {rmSync(root,{recursive:true,force:true});}
},60000);
