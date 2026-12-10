import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {collectNativeBundle,installNativeBundle} from './native-agent-release.mjs';
import releases from './fleet-worker/managed-investigation-release.cjs';
const {defaults,protectedBytes,protectedDirectory,digest,check,createManagedReleaseReader,registeredWorktrees,profileConfig,profileFile}=releases;
const brainRoot=fileURLToPath(new URL('../',import.meta.url));
const hex=/^[a-f0-9]{64}$/;
const put=(file,bytes,mode)=>fs.writeFile(file,bytes,{mode,flag:'wx'});

async function serviceDirectory(dir,uid,gid,mode){
  try {
    await fs.mkdir(dir,{mode});
    if(uid!==process.getuid()) await fs.chown(dir,uid,gid);
  } catch(error) {if(error.code!=='EEXIST')throw error;}
  const st=await fs.lstat(dir);
  check(st.isDirectory() && st.uid===uid && (st.mode&0o777)===mode && await fs.realpath(dir)===dir);
}

function sourceFromGit(runner) {
  return (revision,name)=>{
    check(revision===runner.release_commit);
    return execFileSync('/usr/bin/git',['--no-replace-objects','-c','safe.directory='+runner.release_repo,'-C',runner.release_repo,
      'cat-file','blob',revision+':packages/brain/'+name],{env:{PATH:'/usr/bin:/bin',HOME:'/var/empty',GIT_NO_LAZY_FETCH:'1',
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'},timeout:10000,maxBuffer:2*1024*1024});
  };
}

// 只有 M4 正式安装者执行。角色、代码、旧许可均从本机受保护配置与已验 Git 发行取得。
export async function stageManagedInvestigation(opts=defaults,sourceFile) {
  check(process.getuid()===opts.owner);
  const runner=JSON.parse(protectedBytes(opts.runnerFile,opts));
  const policy=JSON.parse(protectedBytes(opts.policyFile,opts));
  const expectedFields=['auth_identity_sha256','codex_config_present','codex_config_sha256','command','command_sha256','protocol'];
  check(Object.keys(policy).sort().join()===expectedFields.sort().join() && policy.protocol==='managed-coding-investigation-policy/v1'
    && hex.test(policy.auth_identity_sha256) && hex.test(policy.command_sha256) && hex.test(policy.codex_config_sha256)
    && typeof policy.codex_config_present==='boolean' && (policy.codex_config_present || policy.codex_config_sha256===digest('')));
  check(/^[a-f0-9]{40}$/.test(runner.release_commit) && runner.accounts?.team6?.mode==='subscription');
  const authHome=runner.accounts.team6.home;
  check(path.isAbsolute(authHome) && await fs.realpath(authHome)===authHome);
  const authStat=await fs.lstat(authHome);
  check(authStat.isDirectory() && (authStat.mode&0o777)===0o700);
  if(opts===defaults) {
    check(authStat.uid!==0 && policy.command.startsWith('/usr/local/libexec/cecelia/toolchain/'));
    protectedDirectory(path.dirname(opts.releaseRoot),opts);
    protectedDirectory(path.dirname(opts.serviceRoot),opts);
    protectedDirectory(path.dirname(fileURLToPath(import.meta.url)),opts);
    const serviceUid=Number(execFileSync('/usr/bin/id',['-u','_cecelia'],{encoding:'utf8'}));
    check(authStat.uid===serviceUid);
    execFileSync('/usr/bin/codesign',['--verify','--strict',policy.command],{stdio:'ignore'});
  }
  check(digest(protectedBytes(policy.command,opts,384*1024*1024))===policy.command_sha256);
  const {files,sha256}=await collectNativeBundle(brainRoot);
  const readBlob=sourceFile??sourceFromGit(runner);
  for(const file of files) {
    if(digest(await readBlob(runner.release_commit,file.path))!==file.sha256) throw Error('managed_investigation_source_mismatch');
  }
  const state=path.join(opts.serviceRoot,'sessions'),cwd=path.join(opts.serviceRoot,'workspace');
  const profile={tenant:'default',department:'coding-investigation',role:'research',account_ref:'brain-default',
    auth_mode:'subscription',codex_home:authHome,auth_identity_sha256:policy.auth_identity_sha256,
    codex_config_present:policy.codex_config_present,codex_config_sha256:policy.codex_config_sha256,
    command:policy.command,command_sha256:policy.command_sha256,home:'/private/var/empty',cwd,
    models:['gpt-6.2-sol'],model_aliases:{'gpt-6.2-sol':'gpt-6.2-sol'},thinking:['medium'],timeout_ms:1800000,
    skill_roots:[],skills:{}};
  const worktrees=registeredWorktrees(runner);
  if(worktrees)profile.managed_product_worktrees=worktrees;
  await serviceDirectory(opts.serviceRoot,opts.owner,process.getgid(),opts===defaults?0o755:0o700);
  await serviceDirectory(state,authStat.uid,authStat.gid,0o700);
  await serviceDirectory(cwd,authStat.uid,authStat.gid,0o700);
  await fs.mkdir(opts.releaseRoot,{recursive:true,mode:0o755});
  protectedDirectory(opts.releaseRoot,opts);
  const tmp=await fs.mkdtemp(path.join(opts.releaseRoot,'.prepare-'));
  try {
    const configPath=path.join(tmp,'operator.json'),investigationProfilePath=path.join(tmp,'role.json');
    await put(configPath,JSON.stringify({protocol:'native-agent-config/v1',state_dir:state,profiles:[]}),0o600);
    await put(investigationProfilePath,JSON.stringify(profile),0o600);
    const staged=await installNativeBundle({root:path.join(tmp,'stage'),files,sha256,configPath,investigationProfilePath,managedInvestigation:true});
    const cert={protocol:'managed-investigation-release/v1',bundle_sha256:sha256,
      files:files.map(f=>[f.path,f.sha256]),config_sha256:digest(await fs.readFile(staged.config_path))};
    await put(path.join(staged.directory,'release-certificate.json'),JSON.stringify(cert),0o444);
    for(const entry of await fs.readdir(staged.directory,{recursive:true,withFileTypes:true})){
      const file=path.join(entry.parentPath??entry.path,entry.name);
      await fs.chmod(file,entry.isDirectory()?0o755:0o444);
    }
    await fs.chmod(staged.directory,0o755);
    const finalDir=path.join(opts.releaseRoot,sha256);
    try {await fs.rename(staged.directory,finalDir);} catch(error) {
      if(!['ENOTEMPTY','EEXIST'].includes(error.code))throw error;
    }
    const saved=JSON.parse(protectedBytes(path.join(finalDir,'release-certificate.json'),opts));
    const reader=createManagedReleaseReader(opts);
    const original=await reader.openManagedInvestigationRelease(sha256);
    if(saved.config_sha256!==cert.config_sha256) {
      const selected=profileConfig(JSON.parse(protectedBytes(original.config_path,opts)),runner);
      const bytes=Buffer.from(JSON.stringify(selected)+'\n');
      check(digest(bytes)===cert.config_sha256);
      const target=profileFile(finalDir,digest(JSON.stringify(selected)));
      const profiles=path.dirname(path.dirname(target));
      await fs.mkdir(profiles,{recursive:true,mode:0o755});protectedDirectory(profiles,opts);
      const pending=path.join(tmp,'profile');await fs.mkdir(pending,{mode:0o755});
      await put(path.join(pending,'operator-config.json'),bytes,0o444);
      try{await fs.rename(pending,path.dirname(target));}catch(error){if(!['ENOTEMPTY','EEXIST'].includes(error.code))throw error;}
      check(protectedBytes(target,opts).equals(bytes));
    }
    const admissions=path.join(opts.releaseRoot,'admissions');
    await fs.mkdir(admissions,{recursive:true,mode:0o755});protectedDirectory(admissions,opts);
    const file=path.join(admissions,runner.release_commit+'.json');
    const admission=JSON.stringify({protocol:'managed-investigation-admission/v1',release_commit:runner.release_commit,bundle_sha256:sha256});
    const stagedAdmission=path.join(tmp,'admission.json');
    await put(stagedAdmission,admission,0o444);
    try {await fs.link(stagedAdmission,file);} catch(error){if(error.code!=='EEXIST')throw error;}
    await fs.unlink(stagedAdmission);
    check(protectedBytes(file,opts).toString()===admission);
    return await reader.prepareManagedInvestigationRelease(sha256);
  } finally {await fs.rm(tmp,{force:true,recursive:true});}
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  try {check(process.argv.length===3 && process.argv[2]==='--apply');
    console.log(JSON.stringify(await stageManagedInvestigation()));}
  catch(error) {console.error(/^managed_investigation_[a-z_]+$/.test(error.message)?error.message:'managed_investigation_activation_unverified');process.exitCode=1;}
}
