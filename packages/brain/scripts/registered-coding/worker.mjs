import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import runner from '../fleet-worker/coding-runner.cjs';
import registry from '../fleet-worker/managed-coding-repositories.cjs';
import { readRegisteredQaRepository } from '../fleet-worker/poteto-qa-probe.mjs';
import { checkProductPlan, productPlanDigest } from './grants.mjs';

export const configDirectory='/usr/local/etc/cecelia';
const defaults={runner:path.join(configDirectory,'poteto-runner.json'),qa:path.join(configDirectory,'poteto-qa-repositories.json')};
const check=(condition,code)=>{if(!condition)throw Error('registered_coding_'+code);};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const overlap=(a,b)=>a===b || a.startsWith(b+path.sep) || b.startsWith(a+path.sep);
const git=(repo,...args)=>execFileSync('/usr/bin/git',['--no-replace-objects','-c','safe.directory='+repo,'-C',repo,...args],{
  env:{PATH:'/usr/bin:/bin',HOME:'/var/empty',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1'},
  stdio:['ignore','pipe','ignore'],timeout:15_000,maxBuffer:8*1024*1024,
});

export function readOperatorFile(file,ownerUid,limit=65536) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {
    const stat=fs.fstatSync(fd);
    check(stat.isFile() && stat.nlink===1 && [0,ownerUid].includes(stat.uid) && !(stat.mode & 0o022)
      && stat.size<=limit,'file_unprotected');
    return JSON.parse(fs.readFileSync(fd,'utf8'));
  } finally {fs.closeSync(fd);}
}

function atomicJson(file, value) {
  const prior=fs.existsSync(file) ? fs.statSync(file) : null;
  const stage=path.join(path.dirname(file),'.pstack-'+randomUUID());
  const fd=fs.openSync(stage,'wx',0o600);
  try {
    if (prior && process.getuid()===0) fs.fchownSync(fd,prior.uid,prior.gid);
    fs.fchmodSync(fd,prior ? prior.mode & 0o777 : 0o644);
    fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');
    fs.fsyncSync(fd);
    fs.renameSync(stage,file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(stage,{force:true});
  }
}

function checkoutIdentity(repo,expected) {
  check(fs.realpathSync(repo)===repo && fs.statSync(repo).isDirectory(),'checkout_invalid');
  const url=git(repo,'config','--local','--get','remote.origin.url').toString().trim();
  check([`https://github.com/${expected}`,`https://github.com/${expected}.git`,`git@github.com:${expected}.git`].includes(url),'checkout_origin_mismatch');
  return commonGitDirectory(repo);
}

function commonGitDirectory(repo) {
  return fs.realpathSync(git(repo,'rev-parse','--path-format=absolute','--git-common-dir').toString().trim());
}

function verifyActiveRelease(cfg,plan) {
  const source=file=>git(cfg.release_repo,'show',plan.release_commit+':packages/brain/scripts/fleet-worker/'+file);
  const actual=runner.loadCodingLauncher(path.join(configDirectory,'coding-launcher.json'));
  const qa=runner.loadCodingLauncher(path.join(configDirectory,'poteto-qa-launcher.json'),{requireRelease:true});
  for (const launcher of [actual,qa]) {
    check(launcher && sha(fs.readFileSync(launcher.launcher))===launcher.launcherSha256,'launcher_unverified');
  }
  const runtime='/usr/local/libexec/cecelia/fleet-worker';
  const fleet=['coding-poteto.cjs','coding-http.cjs','coding-runner.cjs','managed-coding-repositories.cjs','poteto-qa-probe.mjs','poteto-qa-cases.mjs'];
  const launcherDir=path.dirname(actual.launcher);
  const required=[...fleet.map(file=>[runtime,file]),...fleet.slice(0,4).map(file=>[launcherDir,file])];
  for(const [dir,file] of required) {
    const installed=path.join(dir,file);
    runner.requireProtectedParents(installed);
    const stat=fs.lstatSync(installed);
    check(stat.isFile() && stat.uid===0 && !(stat.mode & 0o022) && fs.readFileSync(installed).equals(source(file)),'fleet_release_mismatch');
  }
  for(const file of ['poteto-qa-probe.mjs','poteto-qa-cases.mjs']) {
    check(fs.readFileSync(path.join(path.dirname(qa.launcher),file)).equals(source(file)),'qa_release_mismatch');
  }
  return [runtime,launcherDir,path.dirname(qa.launcher)];
}

const researchRoot='/usr/local/libexec/cecelia';
function registeredResearchReceipt(cfg,files,options={}) {
  const policy=path.join(path.dirname(files.runner),'managed-investigation-policy.json');
  const releases=options.releases??path.join(researchRoot,'managed-investigation-releases');
  // 历史主机没有部署受管调查；已经启用的主机不能因策略丢失而退回旧路径。
  if(!fs.lstatSync(policy,{throwIfNoEntry:false}) && !fs.lstatSync(releases,{throwIfNoEntry:false}))return null;
  const root=options.authority??path.join(researchRoot,'pstack-combined-rollout');
  const relative='packages/brain/scripts/deploy-managed-investigation.mjs';
  const file=path.join(root,cfg.release_commit,'authority',relative);
  const protectedRoot=options.protectedRoot??'/',uid=options.owner??0;
  function protectedFile(name){
    check(fs.realpathSync(name)===name,'investigation_authority_invalid');
    const stat=fs.lstatSync(name);
    check(stat.isFile() && stat.nlink===1 && stat.uid===uid && !(stat.mode&0o022),'investigation_authority_invalid');
    for(let dir=path.dirname(name);;dir=path.dirname(dir)){
      const parent=fs.lstatSync(dir);
      check(parent.isDirectory() && [0,uid].includes(parent.uid) && !(parent.mode&0o022),'investigation_authority_invalid');
      if(dir===protectedRoot)break;
      check(dir!=='/','investigation_authority_invalid');
    }
    return fs.readFileSync(name);
  }
  protectedFile(policy);
  check(protectedFile(file).equals(git(cfg.release_repo,'cat-file','blob',cfg.release_commit+':'+relative)),'investigation_authority_invalid');
  const activate=options.activate??(script=>JSON.parse(execFileSync(process.execPath,[script,'--apply'],{
    cwd:'/',env:{PATH:'/usr/bin:/bin',HOME:'/var/empty'},timeout:120_000,maxBuffer:65536,encoding:'utf8'})));
  const receipt=activate(file);
  check(/^[0-9a-f]{64}$/.test(receipt.bundle_sha256),'investigation_profile_unverified');
  const dir=path.join(releases,receipt.bundle_sha256);
  const config=JSON.parse(protectedFile(receipt.config_path)),pin=sha(JSON.stringify(config));
  check([path.join(dir,'operator-config.json'),path.join(dir,'profiles',pin,'operator-config.json')].includes(receipt.config_path)
    && config.bundle_sha256===receipt.bundle_sha256 && config.profiles?.length===1
    && isDeepStrictEqual(config.profiles[0].managed_product_worktrees,{root:cfg.worktree_root,registered:Object.keys(cfg.registered_products).sort()}),
    'investigation_profile_unverified');
  return {bundle_sha256:receipt.bundle_sha256,config_digest:pin};
}

export function prepareRegisteredWorker(plan,{apply=false,files=defaults,ownerUid=0,verifyRelease=verifyActiveRelease,research}={}) {
  checkProductPlan(plan);
  if (ownerUid===0) {
    check(!apply || process.getuid()===0,'operator_required');
    runner.requireProtectedParents(files.runner);
    if (fs.existsSync(files.qa)) runner.requireProtectedParents(files.qa);
  }
  const cfg=readOperatorFile(files.runner,ownerUid,16384);
  check(cfg.release_commit===plan.release_commit,'release_drift');
  const base=cfg.registered_products ?? {};
  const product={base_branch:plan.base_branch,...(plan.github_credential==='worker'?{github_credential:'worker'}:{github_credential_file:plan.github_credential_file})};
  const qaProduct={repo:plan.repo,base_branch:plan.base_branch,repository:plan.qa_checkout,image:plan.qa_image};
  const profiles=fs.existsSync(files.qa) ? readOperatorFile(files.qa,ownerUid) : {schema_version:'poteto-qa-repositories/v1',repositories:[]};
  const currentQa=readRegisteredQaRepository(plan.repo,()=>profiles);
  check(!currentQa || isDeepStrictEqual(currentQa,qaProduct),'qa_config_conflict');
  check(!Object.hasOwn(cfg.repositories,plan.repo) || cfg.repositories[plan.repo]===plan.checkout,'checkout_conflict');
  check(!Object.hasOwn(base,plan.repo) || isDeepStrictEqual(base[plan.repo],product),'runner_config_conflict');
  const selected=[plan.checkout,plan.qa_checkout];
  const gitDirs=selected.map(repo=>checkoutIdentity(repo,plan.repo));
  check(!overlap(gitDirs[0],gitDirs[1]),'checkout_not_independent');
  const releaseRoots=verifyRelease(cfg,plan) ?? [];
  const sourceDirectories=[cfg.release_repo,cfg.skills_repo,cfg.workspace_skills_repo,cfg.toonflow_skills_repo,
    ...Object.entries(cfg.repositories).filter(([repo])=>repo!==plan.repo).map(([,dir])=>dir),
    ...profiles.repositories.filter(row=>row.repo!==plan.repo).map(row=>row.repository)].filter(Boolean);
  const releaseAndSources=[...sourceDirectories,...releaseRoots,cfg.worktree_root].map(dir=>
    fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir));
  const sourceGitDirs=sourceDirectories.filter(dir=>fs.existsSync(path.join(dir,'.git'))
    || fs.existsSync(path.join(dir,'HEAD')) && fs.existsSync(path.join(dir,'objects'))).map(commonGitDirectory);
  const protectedPaths=[...releaseAndSources,...sourceGitDirs,path.dirname(files.runner),...Object.values(cfg.accounts).map(a=>fs.realpathSync(a.home))];
  check(!gitDirs.some(dir=>protectedPaths.some(other=>overlap(dir,other))),'checkout_not_independent');
  check(!selected.some(dir=>protectedPaths.some(other=>overlap(dir,other))),'checkout_overlaps_authority');
  const credentialPaths=[...Object.values(base).map(entry=>entry.github_credential_file),plan.github_credential_file].filter(Boolean);
  for (const file of credentialPaths) {
    const target=fs.realpathSync(file);
    check(![...selected,...gitDirs,...releaseAndSources,...sourceGitDirs].some(dir=>overlap(target,dir)),'credential_overlaps_checkout');
  }
  if(plan.github_credential_file) {
    if (ownerUid===0) runner.requireProtectedParents(plan.github_credential_file);
    check(fs.realpathSync(plan.github_credential_file)===plan.github_credential_file,'credential_invalid');
    const scoped=readOperatorFile(plan.github_credential_file,ownerUid,16384);
    check(!(fs.lstatSync(plan.github_credential_file).mode & 0o037) && scoped.repository===plan.repo
      && typeof scoped.token==='string' && /^\S+$/.test(scoped.token),'credential_invalid');
  }
  const next={...cfg,registered_products:{...base,[plan.repo]:product},repositories:{...cfg.repositories,[plan.repo]:plan.checkout}};
  const qaNext=currentQa ? profiles : {...profiles,repositories:[...profiles.repositories,qaProduct]};
  check(registry.resolveRegisteredWorkerBaseBranch(next,plan.repo)===plan.base_branch
    && isDeepStrictEqual(readRegisteredQaRepository(plan.repo,()=>qaNext),qaProduct)
    && Buffer.byteLength(JSON.stringify(next,null,2)+'\n')<=16384 && Buffer.byteLength(JSON.stringify(qaNext,null,2)+'\n')<=65536,'config_invalid');
  let confirmed;
  if (apply) {
    if(!isDeepStrictEqual(qaNext,profiles)) atomicJson(files.qa,qaNext);
    if(!isDeepStrictEqual(next,cfg)) atomicJson(files.runner,next);
    check(isDeepStrictEqual(readOperatorFile(files.runner,ownerUid),next)
      && isDeepStrictEqual(readOperatorFile(files.qa,ownerUid),qaNext),'config_readback_failed');
    confirmed=registeredResearchReceipt(next,files,research);
  }
  return {schema_version:'pstack-worker-enrollment/v1',status:apply?'applied':'planned',
    plan_sha256:productPlanDigest(plan),operator:os.userInfo().username,...(confirmed?{managed_investigation:confirmed}:{})};
}
