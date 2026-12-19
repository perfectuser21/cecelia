// A capability consumes one JSON value. Device access, writes and retry decisions stay outside it.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';

const digest=data=>createHash('sha256').update(data).digest('hex');
const hex=/^[a-f0-9]{64}$/;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const fail=(error,repairable=false)=>{throw Object.assign(new Error(error),{response:{ok:false,error,repairable}});};
function read(file,limit=1024*1024) {
  if(fs.realpathSync(file)!==file)fail('path_invalid');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size>limit)fail('size_invalid');
    const data=fs.readFileSync(fd);
    if(data.length>limit)fail('size_invalid');
    return data;
  }finally{fs.closeSync(fd);}
}
function local(workspace,relative,limit){
  if(!relative||path.isAbsolute(relative))fail('relative_path_required');
  const file=path.resolve(workspace,relative);
  if(!file.startsWith(workspace+path.sep))fail('outside_workspace');
  return read(file,limit);
}
function mkdir(dir){
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(fs.realpathSync(dir)!==dir)fail('path_invalid');
  return dir;
}
function write(file,bytes){
  const temp=file+'.'+randomUUID();
  fs.writeFileSync(temp,bytes,{mode:0o600,flag:'wx'});
  fs.renameSync(temp,file);
}

// Load standard modules before imposing the OS policy. The parser sees no environment,
// filenames, database handles or device descriptors. Never fall back to unconfined execution.
const runner=String.raw`
import sys,io,os,ctypes,resource,json,re,base64,hashlib,math,collections,unicodedata
import xml.etree.ElementTree as ET
def limits():
    resource.setrlimit(resource.RLIMIT_CPU,(2,2))
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    resource.setrlimit(resource.RLIMIT_FSIZE,(0,0))
    if sys.platform=="linux":
        resource.setrlimit(resource.RLIMIT_AS,(192*1024*1024,)*2)
def isolate():
    if sys.platform=="darwin":
        lib=ctypes.CDLL("/usr/lib/libsandbox.dylib")
        if lib.sandbox_init(b"(version 1)(deny default)(allow sysctl-read)",0,None)!=0:
            raise RuntimeError()
    elif sys.platform=="linux":
        lib=ctypes.CDLL("libseccomp.so.2")
        lib.seccomp_init.restype=ctypes.c_void_p
        ctx=ctypes.c_void_p(lib.seccomp_init(0))
        if not ctx: raise RuntimeError()
        for key in "read write close fstat newfstatat brk munmap mremap mmap mprotect futex clock_gettime getpid gettid rt_sigaction rt_sigreturn rt_sigprocmask sigaltstack exit exit_group lseek madvise getrandom".split():
            num=lib.seccomp_syscall_resolve_name(key.encode())
            if num>=0 and lib.seccomp_rule_add(ctx,0x7fff0000,num,0): raise RuntimeError()
        if lib.seccomp_load(ctx): raise RuntimeError()
    else: raise RuntimeError()
try:
    request=json.load(sys.stdin)
    sys.stdin=io.StringIO(json.dumps(request['input']))
    limits()
except BaseException:
    sys.exit(70)
try:
    # CPython may read source lines when formatting syntax errors. Compile under
    # resource limits, but execute only after the OS sandbox is active.
    code=compile(request['source'],'<capability>','exec')
except (SyntaxError,ValueError):
    sys.exit(71)
try:
    isolate()
except BaseException:
    sys.exit(70)
# Avoid traceback formatting that tries to read files in isolated Python 3.14.
try:
    exec(code,{'__name__':'__main__'})
except BaseException:
    sys.exit(1)
`;
function execute(source,input,deadline){
  const remaining=deadline-Date.now();
  if(remaining<=0)fail('deadline');
  const result=spawnSync('/usr/bin/python3',['-I','-S','-B','-c',runner],{
    input:JSON.stringify({input,source}),env:{},cwd:'/',timeout:Math.min(remaining,4000),
    killSignal:'SIGKILL',maxBuffer:1024*1024,encoding:'utf8',
  });
  if(result.error||result.signal||result.status===70)fail('isolation_or_resource_failure');
  if(result.status===71)fail('invalid_source',true);
  if(result.status!==0)return {error:true};
  let value;
  try{value=JSON.parse(result.stdout);}catch{fail('invalid_output',true);}
  if(!object(value))fail('invalid_output',true);
  return {value};
}
function verify(source,tests,deadline) {
  if(!Array.isArray(tests)||!tests.length||tests.length>64||!tests.some(t=>object(t.expected)))fail('tests_invalid');
  for(const [index,t] of tests.entries()){
    const answer=execute(source,t.input,deadline);
    if(t.error===true?!answer.error:answer.error||!isDeepStrictEqual(answer.value,t.expected))
      fail('regression_'+index,true);
  }
}
function load(context,id){
  const {root,store,scope,workspace,runId,digest:expected,deadlineMs}=context;
  if(![root,store,workspace].every(p=>path.isAbsolute(p)&&fs.realpathSync(p)===p)
    ||typeof runId!=='string'||!runId||typeof scope!=='string'||!scope
    ||!Number.isSafeInteger(deadlineMs)||Date.now()>=deadlineMs)fail('context_invalid');
  if(!Array.isArray(context.allowed)||!context.allowed.includes(id)
    ||id.length>96||!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(id))fail('not_declared');
  const bytes=read(path.join(root,'catalog.json'),4194304);
  if(digest(bytes)!==expected)fail('catalog_changed');
  const catalog=JSON.parse(bytes),entry=catalog.capabilities?.[id];
  if(catalog.schema!==1||!hex.test(entry?.sha256))fail('not_registered');
  const baseline=read(path.join(root,id,'main.py'),65536);
  if(digest(baseline)!==entry.sha256)fail('source_changed');
  const dir=mkdir(path.join(store,digest(scope),expected,id));
  const releases=mkdir(path.join(dir,'releases'));
  const pin=path.join(mkdir(path.join(workspace,'evidence')),'.pin-'+digest(JSON.stringify([runId,scope,expected,id])));
  // Atomic hard-link publication: a dead process cannot leave a promotion lock.
  const current=()=>{
    const files=fs.readdirSync(releases).filter(f=>/^v[0-9]{12}$/.test(f)).sort();
    const last=files.at(-1);
    if(!last)return {sequence:0,version:entry.sha256};
    return {sequence:Number(last.slice(1)),version:read(path.join(releases,last),64).toString()};
  };
  const pinned=fs.existsSync(pin)?JSON.parse(read(pin,1024)):current();
  const {version}=pinned;
  if(!hex.test(version))fail('invalid_version');
  const source=version===entry.sha256?baseline:read(path.join(dir,version+'.py'),65536);
  if(digest(source)!==version)fail('version_changed');
  if(!fs.existsSync(pin))write(pin,JSON.stringify(pinned));
  return {dir,releases,pin,pinned,version,current,source:source.toString(),tests:entry.tests};
}
function action(context,op,id,args,state){
  const {workspace,deadlineMs}=context;
  const {dir,releases,pin,version,current,source,tests}=state;
  const pending=!!state.pinned.previous;
  if(op==='show')return {ok:true,id,version,source,pending};
  if(!['run','propose','accept'].includes(op)||args.length!==(op==='run'?1:2))fail('usage');
  const input=JSON.parse(local(workspace,args.at(-1),4194304));
  if(!object(input))fail('input_invalid');
  if(op==='run'){
    const answer=execute(source,input,deadlineMs);
    if(answer.error)fail('input_or_parser_error',true);
    return {ok:true,id,version,pending,result:answer.value};
  }
  const {sequence}=state.pinned;
  const active=current();
  const previous=state.pinned.previous??version;
  if(active.sequence!==sequence||active.version!==previous||!isDeepStrictEqual(state.pinned,JSON.parse(read(pin,1024))))fail('stale_candidate');
  const inputHash=digest(JSON.stringify(input));
  if(op==='accept'){
    if(!pending||args[0]!==version||state.pinned.inputHash!==inputHash)fail('accept_mismatch');
    verify(source,tests,deadlineMs);
    const answer=execute(source,input,deadlineMs);
    if(answer.error||digest(JSON.stringify(answer.value))!==state.pinned.resultHash)fail('replay_mismatch',true);
    if(Date.now()>=deadlineMs)fail('deadline');
    const commit=path.join(releases,'v'+String(sequence+1).padStart(12,'0'));
    const temp=path.join(releases,randomUUID());
    fs.writeFileSync(temp,version,{mode:0o600,flag:'wx'});
    try{fs.linkSync(temp,commit);}catch{fail('stale_candidate');}finally{fs.unlinkSync(temp);}
    write(pin,JSON.stringify({version,sequence:sequence+1}));
    return {ok:true,id,previous,version,pending:false};
  }
  const proposal=local(workspace,args[0],65536),next=digest(proposal);
  if(next===version)fail('unchanged',true);
  const candidate=proposal.toString();
  verify(candidate,tests,deadlineMs);
  const answer=execute(candidate,input,deadlineMs);
  if(answer.error)fail('replay_failed',true);
  if(!isDeepStrictEqual(answer,execute(candidate,input,deadlineMs)))fail('unstable',true);
  if(Date.now()>=deadlineMs)fail('deadline');
  write(path.join(dir,next+'.py'),proposal);
  write(pin,JSON.stringify({sequence,previous,version:next,inputHash,resultHash:digest(JSON.stringify(answer.value))}));
  return {ok:true,id,previous,version:next,pending:true,result:answer.value};
}
const [op,id,...args]=process.argv.slice(2);
let response,log,version;
const start=Date.now();
try{
  const context=JSON.parse(read(process.env.CECELIA_CAPABILITY_CONTEXT,65536));
  const state=load(context,id);
  version=state.version;
  const file=path.join(mkdir(path.join(context.workspace,'evidence')),'capabilities.jsonl');
  log=fs.openSync(file,fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK,0o600);
  if(!fs.fstatSync(log).isFile())fail('invalid_log');
  response=action(context,op,id,args,state);
}catch(e){response=e.response??{ok:false,error:'invalid_configuration_or_input',repairable:false};}
if(log!==undefined){
  fs.writeSync(log,JSON.stringify({op:['run','propose','show','accept'].includes(op)?op:'unknown',id,ok:response.ok,
    version:response.version??version,previous:response.previous,pending:response.pending,error:response.error,elapsed_ms:Date.now()-start,at:new Date().toISOString()})+'\n');
  fs.closeSync(log);
}
process.stdout.write(JSON.stringify(response)+'\n');
if(!response.ok)process.exitCode=1;
