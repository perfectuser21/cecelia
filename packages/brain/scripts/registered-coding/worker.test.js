import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { prepareRegisteredWorker } from './worker.mjs';
let root, plan, cfg, files, options;
const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-C',cwd,...args],{stdio:'pipe'});
const save=(name,data)=>fs.writeFileSync(name,JSON.stringify(data),{mode:0o600});
const read=name=>JSON.parse(fs.readFileSync(name));
const mkdir=name=>{const dir=path.join(root,name);fs.mkdirSync(dir);return dir;};
beforeEach(()=>{
  root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pstack-product-operator-')));
  plan={repo:'perfectuser21/skills-example',task_id:randomUUID(),actor:'owner',node_version_id:randomUUID(),release_commit:'a'.repeat(40),
    base_branch:'release/active',checkout:mkdir('product'),qa_checkout:mkdir('qa'),qa_image:'sha256:'+'b'.repeat(64),github_credential:'worker'};
  const authority=mkdir('config');
  files={runner:path.join(authority,'poteto-runner.json'),qa:path.join(authority,'poteto-qa-repositories.json')};
  cfg={release_commit:plan.release_commit,release_repo:mkdir('release'),skills_repo:mkdir('skills'),worktree_root:mkdir('worktrees'),
    repositories:{'perfectuser21/cecelia':mkdir('cecelia')},accounts:{team6:{home:mkdir('auth')}}};
  for (const repo of [plan.checkout,plan.qa_checkout]) {
    git(repo,'init','-q','-b',plan.base_branch);
    git(repo,'remote','add','origin','https://github.com/'+plan.repo+'.git');
  }
  for (const source of [cfg.release_repo,cfg.skills_repo]) {
    git(source,'init','-q'); git(source,'remote','add','origin','https://github.com/'+plan.repo+'.git');
    git(source,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','release');
  }
  save(files.runner,cfg);
  options={files,ownerUid:process.getuid(),verifyRelease:()=>{},research:{releases:path.join(root,'research-releases')}};
});
afterEach(()=>fs.rmSync(root,{recursive:true,force:true}));
it('预览不改文件，签收前逐仓读回两个登记并且可重复执行',()=>{
  expect(prepareRegisteredWorker(plan,options).status).toBe('planned');
  expect(read(files.runner)).toEqual(cfg); expect(fs.existsSync(files.qa)).toBe(false);
  const receipt=prepareRegisteredWorker(plan,{...options,apply:true});
  expect(receipt.status).toBe('applied');
  expect(read(files.runner).registered_products[plan.repo]).toEqual({base_branch:plan.base_branch,github_credential:'worker'});
  expect(read(files.runner).repositories).toEqual({...cfg.repositories,[plan.repo]:plan.checkout});
  expect(read(files.qa).repositories).toEqual([{repo:plan.repo,base_branch:plan.base_branch,repository:plan.qa_checkout,image:plan.qa_image}]);
  expect(prepareRegisteredWorker(plan,{...options,apply:true})).toEqual(receipt);
  const another={...plan,repo:'perfectuser21/example-five',checkout:mkdir('next'),qa_checkout:mkdir('next-qa')};
  for(const repo of [another.checkout,another.qa_checkout]){
    git(repo,'init','-q');git(repo,'remote','add','origin','https://github.com/'+another.repo+'.git');
  }
  prepareRegisteredWorker(another,{...options,apply:true});
  expect(read(files.qa).repositories).toHaveLength(2);
  expect(Object.keys(read(files.runner).registered_products)).toHaveLength(2);
});
it.each(['wrong-origin','shared-checkout','release-drift','settings-conflict','unsafe-file','qa-conflict'])('拒绝 %s 时保留现有权威配置',error=>{
  if(error==='wrong-origin') git(plan.qa_checkout,'remote','set-url','origin','https://github.com/other/name.git');
  if(error==='shared-checkout')plan.qa_checkout=plan.checkout;
  if(error==='release-drift')plan.release_commit='d'.repeat(40);
  if(error==='settings-conflict')save(files.runner,{...cfg,repositories:{...cfg.repositories,[plan.repo]:cfg.skills_repo}});
  if(error==='unsafe-file')fs.chmodSync(files.runner,0o666);
  if(error==='qa-conflict')save(files.qa,{schema_version:'poteto-qa-repositories/v1',repositories:[{repo:plan.repo,base_branch:'main',image:plan.qa_image,repository:plan.qa_checkout}]});
  const initial=read(files.runner);
  expect(()=>prepareRegisteredWorker(plan,{...options,apply:true})).toThrow();
  expect(read(files.runner)).toEqual(initial);
});

it.each(['release_repo','skills_repo'])('拒绝与 %s 共享 Git 元数据的产品 linked worktree', key=>{
  fs.rmSync(plan.checkout,{recursive:true,force:true});
  git(cfg[key],'worktree','add','--detach',plan.checkout,'HEAD');
  expect(()=>prepareRegisteredWorker(plan,{...options,apply:true})).toThrow('checkout_not_independent');
  expect(read(files.runner)).toEqual(cfg);
});
it.each(['product','qa','prior-product','prior-qa','runtime'])('拒绝在 %s 中保存单仓凭据', location=>{
  const prior=mkdir('old-checkout');
  const places={product:plan.checkout,qa:plan.qa_checkout,'prior-product':prior,'prior-qa':prior,runtime:cfg.release_repo};
  if(location==='prior-product')save(files.runner,{...cfg,repositories:{...cfg.repositories,'other/project':prior}});
  if(location==='prior-qa')save(files.qa,{schema_version:'poteto-qa-repositories/v1',
    repositories:[{repo:'other/project',base_branch:'main',repository:prior,image:plan.qa_image}]});
  delete plan.github_credential;
  plan.github_credential_file=path.join(places[location],'secret.json');
  save(plan.github_credential_file,{repository:plan.repo,token:'synthetic-scope'});
  expect(()=>prepareRegisteredWorker(plan,{...options,apply:true})).toThrow('credential_overlaps_checkout');
});
it('原有产品凭据也不能落在新登记的仓库内',()=>{
  const old='other/product';
  const credential=path.join(plan.checkout,'existing-credential.json');
  save(credential,{repository:old,token:'synthetic-existing'});
  save(files.runner,{...cfg,registered_products:{[old]:{base_branch:'main',github_credential_file:credential}}});
  expect(()=>prepareRegisteredWorker(plan,{...options,apply:true})).toThrow('credential_overlaps_checkout');
});
