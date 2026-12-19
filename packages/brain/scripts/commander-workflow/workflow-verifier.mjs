import {createHash} from 'node:crypto';
import {fork} from 'node:child_process';
import fs from 'node:fs';
import {registerHooks} from 'node:module';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const workerFile=fileURLToPath(import.meta.url);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

function resolveFrozen(cwd,files,url){
  if(!url.startsWith('file:'))throw Error('workflow_verifier_dependency_unfrozen');
  const qualified=new URL(url),filename=fileURLToPath(qualified);
  const relative=path.relative(cwd,filename);
  if(qualified.search||qualified.hash||!filename.startsWith(cwd+path.sep)||!Object.hasOwn(files,relative)||fs.realpathSync(filename)!==filename)
    throw Error('workflow_verifier_dependency_unfrozen');
  const source=fs.readFileSync(filename);
  if(hash(source)!==files[relative])throw Error('workflow_verifier_source_drift');
  return source;
}

async function verifyInChild({entry,profile,run,runDir,result,deadlineMs,businessReadback}){
  const cwd=fs.realpathSync(profile.cwd);
  const {files}=profile;
  const hooks=registerHooks({
    resolve(specifier,context,next){
      const resolved=next(specifier,context);
      if(!resolved.url.startsWith('node:'))resolveFrozen(cwd,files,resolved.url);
      return resolved;
    },
    load(url,context,next){
      if(url.startsWith('node:'))return next(url,context);
      const source=resolveFrozen(cwd,files,url);
      return {format:context.format??next(url,context).format,source,shortCircuit:true};
    },
  });
  try{
    if(Date.now()>=deadlineMs)return;
    const {verifyWorkflowDelivery}=await import(pathToFileURL(path.resolve(cwd,entry)).href);
    const remaining=deadlineMs-Date.now();
    if(remaining<=0)return;
    const checked=await verifyWorkflowDelivery({profile,run,runDir,result,
      ...(businessReadback===undefined?{}:{businessReadback}),signal:AbortSignal.timeout(remaining)});
    if(Date.now()<deadlineMs&&checked?.verified===true&&JSON.stringify(checked).length<=32768)
      await new Promise((resolve,reject)=>process.send(checked,error=>error?reject(error):resolve()));
  }finally{hooks.deregister();}
}

export async function runWorkflowVerifier(request,{signal}={}){
  if(signal?.aborted||request.deadlineMs<=Date.now())return;
  return new Promise(resolve=>{
    const env=Object.fromEntries(['PATH','HOME','TMPDIR','LANG','LC_ALL'].filter(name=>process.env[name]!==undefined).map(name=>[name,process.env[name]]));
    const child=fork(workerFile,[],{execArgv:[],env,detached:true,stdio:['ignore','ignore','ignore','ipc']});
    let reply,cancelled=false;
    function stop(){
      cancelled=true;
      if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')child.kill('SIGKILL');}
    }
    const timer=setTimeout(stop,Math.max(0,request.deadlineMs-Date.now()));
    signal?.addEventListener('abort',stop,{once:true});
    child.on('message',value=>{reply=value;});
    child.once('error',stop);
    child.once('close',code=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',stop);
      if(!cancelled&&code===0&&Date.now()<request.deadlineMs){resolve(reply);return;}
      resolve(undefined);
    });
    if(signal?.aborted)stop();
    else child.send(request,error=>{if(error)stop();});
  });
}

if(process.argv[1]&&path.resolve(process.argv[1])===workerFile&&process.send){
  process.once('message',request=>verifyInChild(request).catch(()=>{process.exitCode=1;}).finally(()=>process.disconnect()));
}
