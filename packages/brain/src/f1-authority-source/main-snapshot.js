import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {writeFile,mkdir} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stepSha256} from '../../scripts/sync-steps-from-workspace.mjs';
import {F1_IDENTITY,F1_SOURCE_PATH,F1_RUNTIME_PATHS,SHA,validateF1Definition,sourceFailure} from './policy.js';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function validateF1MainSnapshot(snapshot,revision,bindings){
 try{
  const {snapshot_sha256,...body}=snapshot;
  return snapshot.schema_version===1&&snapshot.repo===F1_IDENTITY.repo&&snapshot.revision===revision
   &&snapshot.status==='verified'&&snapshot.gaps?.length===0&&snapshot.purpose==='f1_source_provenance_only'
   &&snapshot_sha256===stepSha256(body)&&Array.isArray(snapshot.f1_bindings)
   &&snapshot.f1_bindings.length===bindings.length&&stepSha256(snapshot.f1_bindings)===stepSha256(bindings.map(b=>({path:b.path,content_sha256:b.content_sha256})));
 }catch{return false;}
}
/** Protected push-main publisher. This proves source provenance, never QA execution or PASS. */
export function buildF1MainSnapshot(repository,revision){
 if(!SHA.test(revision||''))throw sourceFailure('F1_MAIN_REVISION_INVALID');
 const git=(...args)=>execFileSync('/usr/bin/git',['-C',repository,...args],{encoding:null,maxBuffer:2*1024*1024,env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',LANG:'C'}});
 git('merge-base','--is-ancestor',revision,'refs/remotes/origin/main');
 const read=path=>{const entry=git('ls-tree',revision,'--',path).toString('utf8').trim();if(!/^(100644|100755) blob [a-f0-9]{40}\t/.test(entry))throw sourceFailure('F1_SOURCE_PATH_INVALID');return git('show',`${revision}:${path}`);};
 const bytes=read(F1_SOURCE_PATH),definition=validateF1Definition(JSON.parse(bytes.toString('utf8')));
 const paths=[F1_SOURCE_PATH,...F1_RUNTIME_PATHS,...definition.layers.map(x=>x.driver_path)];
 const f1_bindings=paths.map(path=>{const bytes=read(path);if(!bytes.length||bytes.length>1024*1024)throw sourceFailure('F1_SOURCE_BYTES_INVALID');const content_sha256=hash(bytes),layer=definition.layers.find(x=>x.driver_path===path);if(layer&&layer.content_sha256!==content_sha256)throw sourceFailure('F1_SOURCE_CONTENT_MISMATCH');return {path,content_sha256};});
 const body={schema_version:1,repo:F1_IDENTITY.repo,revision,status:'verified',gaps:[],purpose:'f1_source_provenance_only',f1_bindings};
 return {...body,snapshot_sha256:stepSha256(body)};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REPOSITORY!==F1_IDENTITY.repo||process.env.GITHUB_REF!=='refs/heads/main'
  ||!['push','workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME))throw sourceFailure('F1_MAIN_PUBLISHER_CONTEXT_INVALID');
 const output=process.argv[2];if(!output)throw sourceFailure('F1_MAIN_OUTPUT_INVALID');
 const snapshot=buildF1MainSnapshot(process.cwd(),process.env.GITHUB_SHA);await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify({snapshot},null,2)+'\n');
}
