'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {pathToFileURL} = require('node:url');
const {execFileSync} = require('node:child_process');

const RELEASE_ROOT = '/usr/local/libexec/cecelia/managed-investigation-releases';
const SERVICE_ROOT = '/private/var/lib/cecelia/managed-investigation';
const defaults = Object.freeze({releaseRoot:RELEASE_ROOT,serviceRoot:SERVICE_ROOT,owner:0,protectedRoot:'/',
  runnerFile:'/usr/local/etc/cecelia/poteto-runner.json',
  policyFile:'/usr/local/etc/cecelia/managed-investigation-policy.json'});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function check(ok) { if (!ok) throw Error('managed_investigation_release_unverified'); }
function protectedDirectory(directory, options) {
  const {owner,protectedRoot}=options;
  check(path.resolve(directory)===directory && fs.realpathSync(directory)===directory);
  let cur=directory;
  while(true) {
    const stat=fs.lstatSync(cur);
    check(stat.isDirectory() && [0,owner].includes(stat.uid) && !(stat.mode & 0o022));
    if(cur===protectedRoot) return;
    check(cur!=='/'); cur=path.dirname(cur);
  }
}
function protectedBytes(file, options, max=2*1024*1024) {
  protectedDirectory(path.dirname(file),options);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {
    const stat=fs.fstatSync(fd);
    check(stat.isFile() && stat.nlink===1 && stat.uid===options.owner && !(stat.mode&0o022) && stat.size<=max);
    return fs.readFileSync(fd);
  } finally {fs.closeSync(fd);}
}
// 正式只读角色只能从 root 的仓库登记更新产品列表，角色、账号和所有其他路径保持原发行身份。
function registeredWorktrees(runner) {
  if(runner.worktree_root===undefined)return undefined;
  const root=runner.worktree_root,products=runner.registered_products??{};
  check(root===path.join(path.dirname(runner.accounts.team6.home),'worktrees') && fs.realpathSync(root)===root
    && fs.statSync(root).isDirectory() && typeof products==='object' && !Array.isArray(products));
  const registered=Object.keys(products).sort();
  check(registered.every(repo=>/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repo)));
  return {root,registered};
}
function profileConfig(original,runner) {
  const worktrees=registeredWorktrees(runner);
  const config=structuredClone(original);
  check(config.profiles.length===1 && config.profiles[0].managed_product_worktrees?.root===worktrees?.root);
  if(worktrees)config.profiles[0].managed_product_worktrees=worktrees;
  return config;
}
function profileFile(directory,pin) {
  check(typeof pin==='string' && hex.test(pin));
  return path.join(directory,'profiles',pin,'operator-config.json');
}
function createManagedReleaseReader(opts=defaults) {
  const read=file=>JSON.parse(protectedBytes(file,opts));
  async function openManagedInvestigationRelease(expected,configDigest) {
    check(hex.test(expected));
    const dir=path.join(opts.releaseRoot,expected);
    const cert=read(path.join(dir,'release-certificate.json'));
    check(cert.protocol==='managed-investigation-release/v1' && cert.bundle_sha256===expected && Array.isArray(cert.files));
    const paths=new Set();
    for(const pair of cert.files) {
      check(Array.isArray(pair) && pair.length===2);
      const [name,sha]=pair;
      check(typeof name==='string' && /^[a-zA-Z0-9._/-]+$/.test(name) && !name.split('/').some(part=>['','.','..'].includes(part))
        && !paths.has(name) && hex.test(sha));
      check(digest(protectedBytes(path.join(dir,name),opts))===sha); paths.add(name);
    }
    check(digest(JSON.stringify(cert.files))===expected && paths.has('scripts/native-agent/cli.mjs'));
    let config_path=path.join(dir,'operator-config.json');
    const bytes=protectedBytes(config_path,opts);
    check(digest(bytes)===cert.config_sha256);
    if(configDigest!==undefined && configDigest!==digest(JSON.stringify(JSON.parse(bytes)))) {
      config_path=profileFile(dir,configDigest);
      check(digest(JSON.stringify(read(config_path)))===configDigest);
    }
    return {bundle_sha256:expected,cli_path:path.join(dir,'scripts/native-agent/cli.mjs'),config_path};
  }
  async function prepareManagedInvestigationRelease(expected) {
    check(hex.test(expected));
    const runner=read(opts.runnerFile);
    const {release_commit,release_repo}=runner;
    check(commit.test(release_commit));
    const admissionFile=path.join(opts.releaseRoot,'admissions',release_commit+'.json');
    try {
      const admission=read(admissionFile);
      check(admission.protocol==='managed-investigation-admission/v1' && admission.release_commit===release_commit
        && admission.bundle_sha256===expected);
    } catch(error) {
      if(error.code!=='ENOENT')throw error;
      // 后续正式 Fleet 版本如果研究执行文件逐字节不变，可继续复用已经签放的包。
      // 只从 root 已选的 Git commit 取 blob 作比较，绝不执行 checkout 内的代码。
      check(typeof release_repo==='string' && path.isAbsolute(release_repo) && fs.realpathSync(release_repo)===release_repo);
      const cert=read(path.join(opts.releaseRoot,expected,'release-certificate.json'));
      check(Array.isArray(cert.files) && digest(JSON.stringify(cert.files))===expected);
      for(const [name,hash] of cert.files) {
        const blob=execFileSync('/usr/bin/git',['--no-replace-objects','-c','safe.directory='+release_repo,'-C',release_repo,
          'cat-file','blob',release_commit+':packages/brain/'+name],{timeout:10000,maxBuffer:2*1024*1024,
          env:{PATH:'/usr/bin:/bin',HOME:'/var/empty',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
        check(digest(blob)===hash);
      }
    }
    const release=await openManagedInvestigationRelease(expected);
    const original=read(release.config_path), selected=profileConfig(original,runner);
    const pin=digest(JSON.stringify(selected));
    const current=pin===digest(JSON.stringify(original))?release:await openManagedInvestigationRelease(expected,pin);
    // 登记和撤仓会原子替换 runner。签发期间身份有变，交回给下一次正常预检。
    const latest=read(opts.runnerFile);
    check(latest.release_commit===release_commit && latest.release_repo===release_repo
      && JSON.stringify(registeredWorktrees(latest))===JSON.stringify(registeredWorktrees(runner)));
    return current;
  }
  function frozenRun(state,runId) {
    check(UUID.test(runId));
    protectedDirectory(opts.serviceRoot,opts);
    const dir=path.join(state,runId);
    for(const directory of [state,dir]) {
      const stat=fs.lstatSync(directory);
      check(stat.isDirectory() && stat.uid===process.getuid() && !(stat.mode&0o077));
    }
    const fd=fs.openSync(path.join(dir,'request.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
      const stat=fs.fstatSync(fd);
      check(stat.isFile() && stat.uid===process.getuid() && !(stat.mode&0o077) && stat.nlink===1 && stat.size<12*1024*1024);
      const request=JSON.parse(fs.readFileSync(fd));
      check(request.input?.run_id===runId && request.input?.access==='coding-investigation-read-only/v1'
        && hex.test(request.frozen?.config_digest) && hex.test(request.frozen?.source_digest));
      return request.frozen;
    } finally {fs.closeSync(fd);}
  }
  async function resolveManagedInvestigationRun(expected,current,runId) {
    const state=path.join(opts.serviceRoot,'sessions');
    if(runId!==undefined) {
      check(UUID.test(runId));
      const dir=path.join(state,runId);
      if(fs.lstatSync(dir,{throwIfNoEntry:false})) {
        const frozen=frozenRun(state,runId);
        check(frozen.source_digest===expected);
        return {...await openManagedInvestigationRelease(expected,frozen.config_digest),frozen_run_id:runId};
      }
    }
    return current?prepareManagedInvestigationRelease(expected):openManagedInvestigationRelease(expected);
  }
  async function managedInvestigationMaintenance() {
    const state=path.join(opts.serviceRoot,'sessions');
    let entries;
    try { entries=fs.readdirSync(state,{withFileTypes:true}); }
    catch(error) {if(error.code!=='ENOENT')throw error;
      // 文件不存在只在规范父目录没有被重定向时才证明零。
      const present=name=>{try{return fs.lstatSync(name);} catch(e){if(e.code!=='ENOENT')throw e;return null;}};
      check(!present(state));
      protectedDirectory(path.dirname(opts.serviceRoot),opts);
      if(present(opts.serviceRoot)) protectedDirectory(opts.serviceRoot,opts);
      return {pending:0};
    }
    protectedDirectory(opts.serviceRoot,opts);
    const stat=fs.lstatSync(state);
    check(stat.isDirectory() && stat.uid===process.getuid() && !(stat.mode&0o077));
    const verified=new Map();
    let pending=0;
    for(const entry of entries) {
      check(entry.isDirectory() && UUID.test(entry.name));
      const {source_digest:sha,config_digest:pin}=frozenRun(state,entry.name);
      const key=sha+'/'+pin;
      if(!verified.has(key))verified.set(key,await openManagedInvestigationRelease(sha,pin));
      const release=verified.get(key);
      const root=path.join(opts.releaseRoot,sha);
      const {loadRun,stateOf}=await import(pathToFileURL(path.join(root,'scripts/native-agent/store.mjs')));
      const config=read(release.config_path);
      check(config.state_dir===state);
      const run=loadRun({config,bundle:sha,config_digest:digest(JSON.stringify(config))},entry.name);
      check(run.request.input?.run_id===entry.name && run.request.input?.access==='coding-investigation-read-only/v1');
      const s=stateOf(run);
      if(s.launch_state!=='stopped' || s.execution_stopped!==true || s.result?.child_exited!==true)pending++;
    }
    return {pending};
  }
  return {openManagedInvestigationRelease,prepareManagedInvestigationRelease,resolveManagedInvestigationRun,managedInvestigationMaintenance};
}
module.exports={...createManagedReleaseReader(),createManagedReleaseReader,defaults,protectedBytes,protectedDirectory,digest,check,profileFile,profileConfig,registeredWorktrees};
