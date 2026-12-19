import {execFileSync} from 'node:child_process';
import {lstatSync,mkdirSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {fixedLocalGit,readFixedLocalGitBlob} from './fixed-local-git.mjs';

const business='perfectuser21/cecelia';
const central='perfectuser21/zenithjoy-skills';
const fullCommit=/^[a-f0-9]{40}$/;

function ensureCommit(root,repo,revision){
  const verify=()=>fixedLocalGit(root,['rev-parse','--verify',revision+'^{commit}'],{encoding:'utf8'}).trim()===revision;
  try{if(verify())return;}catch{/* Actions 的合并检出可能不含冻结时的 Git 对象。 */}
  execFileSync('git',['-C',root,'-c','core.hooksPath=/dev/null','-c','credential.helper=',
    'fetch','--quiet','--no-tags','--no-recurse-submodules','--depth=1','https://github.com/'+repo+'.git',revision],{
    env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'https',GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1'},
    timeout:90000,stdio:['ignore','pipe','pipe']
  });
  if(!verify())throw Error('FOUNDATION_FIXED_COMMIT_MISMATCH');
}

export function prepareFoundationSources(root,snapshot,{loadCommit=ensureCommit}={}){
  if(snapshot.repo!==business||snapshot.status!=='verified'||snapshot.gaps?.length!==0
    ||!fullCommit.test(snapshot.revision)||!Array.isArray(snapshot.definitions?.workflows)
    ||!Array.isArray(snapshot.definitions.activities))throw Error('FOUNDATION_FIXED_SNAPSHOT_INVALID');
  const revisions=new Set([snapshot.revision]);
  function track(ref){
    if(!ref)return;
    if(ref.repo!==business||!fullCommit.test(ref.revision))throw Error('FOUNDATION_FIXED_REFERENCE_INVALID');
    revisions.add(ref.revision);
  }
  for(const w of snapshot.definitions.workflows)track(w.payload.contract?.runtime?.profile_ref);
  for(const a of snapshot.definitions.activities){
    if(a.source_repo)track({repo:a.source_repo,revision:a.source_commit});
    for(const b of a.payload.implementation_bindings??[])if(b.status==='verified')track(b);
  }

  const locks=new Set();
  for(const revision of revisions){
    loadCommit(root,business,revision);
    const bytes=readFixedLocalGitBlob(root,{revision,path:'.skills-source.json'},{allowMissing:true});
    if(!bytes)continue;
    const lock=JSON.parse(bytes);
    if(lock.version!==1||lock.repository!==central||!fullCommit.test(lock.revision))throw Error('FOUNDATION_FIXED_LOCK_INVALID');
    locks.add(lock.revision);
  }
  if(!locks.size)return;
  const checkout=join(root,'.skills-source');
  mkdirSync(checkout,{recursive:true});
  if(!lstatSync(checkout).isDirectory())throw Error('FOUNDATION_FIXED_CHECKOUT_INVALID');
  const gitDir=join(checkout,'.git');
  const stat=lstatSync(gitDir,{throwIfNoEntry:false});
  if(stat&&!stat.isDirectory())throw Error('FOUNDATION_FIXED_CHECKOUT_INVALID');
  if(!stat)fixedLocalGit(checkout,['init','--quiet']);
  for(const revision of locks)loadCommit(checkout,central,revision);
}

if(process.argv[1]&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  try{prepareFoundationSources(process.cwd(),JSON.parse(readFileSync(process.argv[2])).snapshot);}
  catch(error){process.stderr.write((/^FOUNDATION_FIXED_[A-Z_]+$/.test(error.message)?error.message:'FOUNDATION_FIXED_SOURCE_UNAVAILABLE')+'\n');process.exitCode=1;}
}
