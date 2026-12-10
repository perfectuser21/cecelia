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
function createManagedReleaseReader(opts=defaults) {
  const read=file=>JSON.parse(protectedBytes(file,opts));
  async function openManagedInvestigationRelease(expected) {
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
    const config_path=path.join(dir,'operator-config.json');
    check(digest(protectedBytes(config_path,opts))===cert.config_sha256);
    return {bundle_sha256:expected,cli_path:path.join(dir,'scripts/native-agent/cli.mjs'),config_path};
  }
  async function prepareManagedInvestigationRelease(expected) {
    check(hex.test(expected));
    const {release_commit,release_repo}=read(opts.runnerFile);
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
    return openManagedInvestigationRelease(expected);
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
      const dir=path.join(state,entry.name),ds=fs.lstatSync(dir);
      check(ds.isDirectory() && ds.uid===process.getuid() && !(ds.mode&0o077));
      // 只使用子目录中记录的摘要定位既有受保护发行。
      const fd=fs.openSync(path.join(dir,'request.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
      let sha;
      try {const s=fs.fstatSync(fd);check(s.isFile() && s.uid===process.getuid() && !(s.mode&0o077) && s.nlink===1 && s.size<12*1024*1024);
        sha=JSON.parse(fs.readFileSync(fd)).frozen?.source_digest;} finally{fs.closeSync(fd);}
      if(!verified.has(sha))verified.set(sha,await openManagedInvestigationRelease(sha));
      const release=verified.get(sha);
      const root=path.dirname(release.config_path);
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
  return {openManagedInvestigationRelease,prepareManagedInvestigationRelease,managedInvestigationMaintenance};
}
module.exports={...createManagedReleaseReader(),createManagedReleaseReader,defaults,protectedBytes,protectedDirectory,digest,check};
