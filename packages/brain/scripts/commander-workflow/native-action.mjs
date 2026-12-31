import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {findPackageJSON} from 'node:module';
import {parse} from 'acorn';
import {createHash} from 'node:crypto';
import {constants} from 'node:os';
import {spawnSync} from 'node:child_process';
import {durableWrite} from '../../src/orchestrator/activity-supervisor.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
const interpreters={'.js':process.execPath,'.mjs':process.execPath,'.cjs':process.execPath,'.py':'python3','.sh':'/bin/bash'};

function readBytes(file,limit,privateOnly=true) {
  requireAction(fs.realpathSync(file)===file,'pending');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    requireAction(stat.isFile()&&stat.size<=limit,'pending');
    if(privateOnly)requireAction(stat.uid===process.getuid()&&stat.nlink===1&&!(stat.mode&0o077),'pending');
    return fs.readFileSync(fd);
  } finally {fs.closeSync(fd);}
}

function requireAction(condition,reason='invalid') {
  if(!condition)throw Error(reason);
}

// 只诊断明确的 ESM 入口首句调用。导入可能提供 require，函数声明也可能提升。
function startsWithUnboundRequire(file,bytes) {
  const ext=path.extname(file);
  if(ext!=='.mjs'&&ext!=='.js')return false;
  try {
    if(ext==='.js'){
      const pkg=findPackageJSON(pathToFileURL(file));
      if(!pkg||JSON.parse(new TextDecoder().decode(readBytes(pkg,1024*1024,false))).type!=='module')return false;
    }
    const {body}=parse(bytes.toString(),{ecmaVersion:'latest',sourceType:'module'});
    if(body.some(n=>n.type==='ImportDeclaration'||n.type.startsWith('Export')||
      (n.type==='FunctionDeclaration'&&n.id.name==='require')))return false;
    const first=body.find(n=>!n.directive&&n.type!=='EmptyStatement');
    let expr=first?.type==='VariableDeclaration'?first.declarations[0].init:first?.expression;
    while(expr?.type==='CallExpression'||expr?.type==='MemberExpression'){
      if(expr.type==='CallExpression'&&expr.callee.type==='Identifier'&&expr.callee.name==='require')return true;
      expr=expr.type==='CallExpression'?expr.callee:expr.object;
    }
  } catch { /* 无确证时沿用原解释器和动作账。 */ }
  return false;
}

function executeScript(interpreter,argv,timeout) {
  let result;
  try {
    result=spawnSync(interpreter,argv,{stdio:'ignore',timeout,killSignal:'SIGKILL'});
  } catch {
    return {kind:'spawn_error'};
  }
  if(result.error?.code==='ETIMEDOUT')return {kind:'timeout'};
  if(result.error)return {kind:'spawn_error'};
  if(result.signal)return {kind:'signal',signal:Object.hasOwn(constants.signals,result.signal)?result.signal:'unknown'};
  if(result.status===0)return null;
  return Number.isInteger(result.status)?{kind:'exit',exit_code:result.status}:{kind:'spawn_error'};
}

function run([key,script,...args]) {
  requireAction(typeof key==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(key)&&script);
  const workspace=process.cwd(),frozen=path.resolve(workspace,'../frozen');
  const input=readBytes(path.join(frozen,'workflow-run-input.json'),4*1024*1024);
  const scope=hash(JSON.stringify([workspace,hash(input)]));
  requireAction(scope===process.env.CECELIA_NATIVE_ACTION_SCOPE,'scope');
  const {task_id,run_id,deadline_ms}=JSON.parse(input);
  const file=path.resolve(script),interpreter=interpreters[path.extname(file)];
  requireAction(interpreter&&(file.startsWith(workspace+'/')||file.startsWith(frozen+'/')));
  const readScript=()=>readBytes(file,8*1024*1024,false);
  const bytes=readScript(),script_sha256=hash(bytes);
  const request={protocol:'native-action/v1',task_id,run_id,scope,key,script_sha256,
    invocation_sha256:hash(JSON.stringify([interpreter,file,args]))};
  const directory=path.join(workspace,'.native-action-'+hash(key));
  const claim=path.join(directory,'claim.json'),receipt=path.join(directory,'receipt.json');
  const success={...request,status:'succeeded',exit_code:0};
  if(startsWithUnboundRequire(file,bytes)&&!fs.lstatSync(directory,{throwIfNoEntry:false}))
    throw Error('unclaimed_require_in_esm');
  try {
    fs.mkdirSync(directory,{mode:0o700});
  } catch(error) {
    if(error.code!=='EEXIST')throw error;
    const stat=fs.lstatSync(directory);
    requireAction(stat.isDirectory()&&stat.uid===process.getuid()&&!(stat.mode&0o077),'pending');
    requireAction(readBytes(claim,4096).equals(Buffer.from(JSON.stringify(request))),'conflict');
    requireAction(readBytes(receipt,4096).equals(Buffer.from(JSON.stringify(success))),'pending');
    return {replayed:true,receipt:success};
  }
  const fd=fs.openSync(workspace,'r');
  try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  durableWrite(claim,request);
  const timeout=deadline_ms-Date.now();
  requireAction(Number.isSafeInteger(timeout)&&timeout>0,'deadline');
  requireAction(hash(readScript())===script_sha256,'conflict');
  const diagnostic=executeScript(interpreter,[file,...args],timeout);
  if(diagnostic){
    durableWrite(path.join(directory,'diagnostic.json'),diagnostic);
    throw Object.assign(Error('pending'),{diagnostic});
  }
  requireAction(hash(readScript())===script_sha256,'pending');
  durableWrite(receipt,success);
  return {replayed:false,receipt:success};
}

try {
  process.stdout.write(JSON.stringify(run(process.argv.slice(2)))+'\n');
} catch(error) {
  const reason=['invalid','scope','conflict','deadline','unclaimed_require_in_esm'].includes(error.message)?error.message:'pending';
  const detail=error.diagnostic?' '+JSON.stringify(error.diagnostic):'';
  process.stderr.write('native_action_'+reason+detail+'\n');
  process.exitCode=1;
}
