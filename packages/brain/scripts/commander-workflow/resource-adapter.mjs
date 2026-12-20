import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';

const invalid=()=>{throw Error('foundation_resource_adapter_invalid');};
const failed=()=>Error('foundation_resource_adapter_failed');
const maxSource=4*1024*1024;
const response=/^[ \t]*\{[ \t]*"status"[ \t]*:[ \t]*"(absent|held|renewed|review)"[ \t]*\}[ \t]*(?:\r?\n)?$/;

function readSource({path:file,sha256},config){
  if(!path.isAbsolute(file)||fs.realpathSync.native(file)!==file||!/^([0-9a-f]{64})$/.test(sha256))invalid();
  for(const dir of [config.state_root,config.bundle_root]){
    const relative=path.relative(fs.realpathSync.native(dir),file);
    if(relative!=='..'&&!relative.startsWith('..'+path.sep))invalid();
  }
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)||stat.nlink!==1||
       !stat.size||stat.size>maxSource)invalid();
    const bytes=Buffer.alloc(stat.size);
    if(fs.readSync(fd,bytes,0,bytes.length,0)!==bytes.length||
       createHash('sha256').update(bytes).digest('hex')!==sha256)invalid();
    return bytes;
  }finally{fs.closeSync(fd);}
}

// 已核验的源码走独立管道，不再按路径打开，也不暴露在命令行中。
const bootstrap='exec(compile(open(3,"rb").read(),"<resource-adapter>","exec"))';

function execute(source,input,signal){
  return new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/python3',['-I','-S','-c',bootstrap],{
      cwd:'/',detached:true,env:{HOME:os.userInfo().homedir,PATH:'/usr/bin:/bin'},
      stdio:['pipe','pipe','pipe','pipe'],
    });
    let done=false,output='',size=0;
    const timer=setTimeout(stop,3000);
    function settle(status){
      if(done)return;
      done=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',stop);
      if(status)resolve(status);
      else reject(failed());
    }
    function stop(){
      if(done)return;
      if(child.pid){
        try{process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}
      }
      for(const stream of child.stdio)stream.destroy();
      settle();
    }
    child.on('error',stop);
    for(const stream of child.stdio)stream.on('error',stop);
    for(const stream of [child.stdout,child.stderr]){
      stream.on('data',chunk=>{
        size+=chunk.length;
        if(size>4096)return stop();
        if(stream===child.stdout)output+=chunk.toString('latin1');
      });
    }
    child.once('close',code=>settle(code===0&&response.exec(output)?.[1]));
    signal?.addEventListener('abort',stop,{once:true});
    child.stdio[3].end(source);
    child.stdin.end(input);
  });
}

export function loadResourceAdapter(ref,config){
  let source;
  try{source=readSource(ref,config);}catch{invalid();}
  return async(payload,signal)=>{
    try{
      const input=JSON.stringify(payload);
      if(!input||signal?.aborted)throw failed();
      return await execute(source,input+'\n',signal);
    }catch{throw failed();}
  };
}
