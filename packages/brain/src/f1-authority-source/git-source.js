import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {readFixedGitFile} from '../workflow-authoring/fixed-git-source.js';
import {readConsumerSourceMainWitness,isTrustedConsumerSourceMainWitness} from '../lib/consumer-source-set.js';
import {assertConsumerScratch} from '../lib/consumer-evidence-store.js';
import {F1_IDENTITY,F1_SOURCE_PATH,F1_RUNTIME_PATHS,F1_POLICY_PATHS,validateF1Definition,sourceFailure} from './policy.js';

import {validateF1MainSnapshot} from './main-snapshot.js';
const exec = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function servingF1FileUrl(repositoryPath,moduleUrl=import.meta.url){
  if(typeof repositoryPath!=='string'||!/^packages\/brain\/[A-Za-z0-9_./-]+$/.test(repositoryPath)
    ||repositoryPath.split('/').some(part=>!part||part==='.'||part==='..'))throw sourceFailure('F1_SOURCE_RUNTIME_PATH_INVALID');
  return new URL('../../'+repositoryPath.slice('packages/brain/'.length),moduleUrl);
}
export async function servingF1PolicyMatches(bindings,revision,{signal}={}) {
  for(const path of F1_POLICY_PATHS){
    const matches=bindings?.filter(item=>item.path===path&&item.repo===F1_IDENTITY.repo&&item.revision===revision);
    if(matches?.length!==1||sha256(await readFile(servingF1FileUrl(path),{signal}))!==matches[0].content_sha256)return false;
  }
  return true;
}
async function git(repository,args) {
  try { return await exec('/usr/bin/git',['-C',repository,...args],{encoding:'utf8',timeout:15000,maxBuffer:2*1024*1024,env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',LANG:'C'}}); }
  catch { throw sourceFailure('F1_SOURCE_GIT_UNAVAILABLE'); }
}
export async function prepareF1Source(pool,input,options={}) {
  const source={repo:F1_IDENTITY.repo,path:F1_SOURCE_PATH,revision:input.revision};
  let checkMain,read;
  let expectedBindings;
  if(input.mode==='scratch_candidate') {
    await assertConsumerScratch(pool);
    if(Object.keys(options).some(key=>key!=='scratch_repository')||!isAbsolute(options.scratch_repository||''))throw sourceFailure('F1_SOURCE_SCRATCH_INVALID');
    const repository=options.scratch_repository;
    checkMain=async()=>{
      await assertConsumerScratch(pool);
      await git(repository,['merge-base','--is-ancestor',input.revision,'refs/heads/main']);
      const origin=(await git(repository,['remote','get-url','origin'])).stdout.trim().replace(/\.git$/,'');
      if(origin!==`https://github.com/${source.repo}`&&origin!==`git@github.com:${source.repo}`)throw sourceFailure('F1_SOURCE_REPO_INVALID');
    };
    read=async path=>{
      const entry=(await git(repository,['ls-tree',input.revision,'--',path])).stdout.trim();
      if(!/^(100644|100755) blob [a-f0-9]{40}\t/.test(entry))throw sourceFailure('F1_SOURCE_PATH_INVALID');
      return Buffer.from((await git(repository,['show',`${input.revision}:${path}`])).stdout);
    };
  } else {
    if(Object.keys(options).length)throw sourceFailure('F1_SOURCE_OPTIONS_INVALID');
    checkMain=async()=>{
      const witness=await readConsumerSourceMainWitness({anchor:{repo:source.repo,revision:source.revision},source_set:[{repo:source.repo,revision:source.revision}],run_id:input.main_run_id});
      if(!isTrustedConsumerSourceMainWitness(witness))throw sourceFailure('F1_SOURCE_MAIN_UNVERIFIED');
      if(expectedBindings&&!validateF1MainSnapshot(witness.witness.snapshot,input.revision,expectedBindings))throw sourceFailure('F1_SOURCE_MAIN_BINDINGS_INVALID');
    };
    read=async path=>Buffer.from(await readFixedGitFile({...source,path}));
  }
  await checkMain();
  const document=await read(source.path);
  if(!document.length||document.length>65536)throw sourceFailure('F1_SOURCE_DEFINITION_INVALID');
  let definition;
  try { definition=validateF1Definition(JSON.parse(document.toString('utf8'))); }
  catch(error) { if(error.code)throw error;throw sourceFailure('F1_SOURCE_DEFINITION_INVALID'); }
  const bindings=[];
  const add=async(path,expected)=>{
    const bytes=await read(path);
    if(!bytes.length||bytes.length>1024*1024)throw sourceFailure('F1_SOURCE_BYTES_INVALID');
    const hash=sha256(bytes);
    if(expected&&hash!==expected)throw sourceFailure('F1_SOURCE_CONTENT_MISMATCH');
    bindings.push({kind:'code',repo:source.repo,path,revision:source.revision,digest:`sha256:${hash}`,content_sha256:hash,status:'verified',validation_scope:'consumer_source'});
    return bytes;
  };
  bindings.push({kind:'code',repo:source.repo,path:source.path,revision:source.revision,digest:`sha256:${sha256(document)}`,content_sha256:sha256(document),status:'verified',validation_scope:'consumer_source'});
  for(const path of F1_RUNTIME_PATHS) {
    const bytes=await add(path);
    if(F1_POLICY_PATHS.includes(path)){
      const local=await readFile(servingF1FileUrl(path));
      if(!bytes.equals(local))throw sourceFailure('F1_SOURCE_RUNTIME_MISMATCH');
    }
  }
  for(const item of definition.layers)await add(item.driver_path,item.content_sha256);
  expectedBindings=bindings;
  await checkMain();
  return {source:{repo:source.repo,path:source.path,commit:source.revision},definition,bindings,checkMain};
}
