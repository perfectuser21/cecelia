import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha=data=>createHash('sha256').update(data).digest('hex');
const need=value=>{if(!value)throw Error('workflow_parent_phase_evidence_invalid');};

function original(root,file){
 need(typeof file==='string'&&/^evidence\/(?:[\w.-]+\/)*[\w.-]+\.json$/.test(file)
  &&file.split('/').every(part=>part!=='.'&&part!=='..'));
 const filename=path.join(root,file);
 need(fs.realpathSync(filename)===filename);
 const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const stat=fs.fstatSync(fd);
  need(stat.isFile()&&stat.uid===process.getuid()&&stat.nlink===1&&stat.size>0&&stat.size<=1024*1024);
  const bytes=fs.readFileSync(fd),after=fs.fstatSync(fd),now=fs.lstatSync(filename);
  need(bytes.length===stat.size&&after.ctimeMs===stat.ctimeMs&&after.nlink===1&&fs.realpathSync(filename)===filename
   &&now.dev===stat.dev&&now.ino===stat.ino);
  const value=JSON.parse(bytes.toString('utf8'));
  need(value&&typeof value==='object'&&!Array.isArray(value));
  return {value,hash:sha(bytes)};
 }finally{fs.closeSync(fd);}
}

// 仅识别直接完成的原生只读查询。此处不授予执行权，也不把本地文件或脚本的打印当作上游查询。
function directCommand(raw){
 if(typeof raw!=='string'||/[\r\n]/.test(raw))return '';
 const wrapper=/^\/(?:usr\/)?bin\/(?:ba|z|da)?sh -(?:l?c) '([^']*)'$/.exec(raw);
 return wrapper?wrapper[1]:raw;
}

function upstream(command,device){
 if(/[;&|<>$\x60\\]/.test(command))return false;
 const pg=/^(?:(?:\/opt\/homebrew|\/usr(?:\/local)?)(?:\/opt\/[\w@.-]+)?\/bin\/)?psql ((?:(?:-[XAtq]+|--no-psqlrc|--tuples-only|--no-align|--quiet|-v [\w]+=[\w.-]+) )*)-c (['"])(SELECT .+)\2$/i.exec(command);
 if(pg){
  const sql=pg[3].replace(/'(?:[^']|'')*'/g,'?');
  return /(?:^| )(-[Atq]*X|--no-psqlrc)/.test(pg[1])&&/^select\s+(?:distinct\s+)?[a-z_*][^']*\s+from\s+[a-z_][\w.]*\s+[^']*\bwhere\s+.*[a-z_]/i.test(sql)
   &&!/(?:--|\/\*|\b(?:into|update|delete|insert|call|copy|create|alter|drop|union|intersect|except)\b)/i.test(sql)
   &&!pg[3].includes(pg[2]);
 }
 const adb=/^(?:(?:\/opt\/homebrew|\/usr(?:\/local)?|\/Users\/[\w.-]+\/Library\/Android\/sdk\/platform-tools)\/)?(?:bin\/)?adb -P (\d+) -s ([\w.:-]+) shell (?:-T )?(?:dumpsys [\w. -]+|getprop [\w.]+|wm size|wm density|cmd package list packages)$/.exec(command);
 return !!adb&&Number(adb[1])===device?.adb_port&&adb[2]===device.adb_serial;
}

function facts(item){
 if(item.type!=='agentMessage'||!/^PHASE_FACTS [^\r\n]+$/.test(item.text)||item.text.length>16384)return;
 return JSON.parse(item.text.slice('PHASE_FACTS '.length));
}

export function phaseObserver({workspace,taskId,runId,resources,instances}){
 const phases=new Map(instances.map(i=>[i.key,{...i,attempt:0}]));
 const reportPaths=new Set();
 const children=new Map(),assigned=new Set(),parentReads=new Map(),commands=new Map();
 function reread(child){
  const {phase}=child;
  return phase.delivery&&phase.files.every((file,i)=>child.reads.get(file)===phase.delivery.checks[i]
   &&original(workspace,file).hash===phase.delivery.checks[i]);
 }
 function observe(parent,{method,params}){
  const thread=params?.threadId,item=params?.item;
  if(!parent||!uuid.test(thread))return;
  const child=children.get(thread);
  if(thread!==parent&&(!child||child.phase.child!==child))return;
  if(method==='turn/started'&&child){
   if(child.ended)child.source=undefined;
   child.finished=false;child.report=undefined;child.rejection=undefined;
   child.ended=false;child.reads.clear();child.queries=new Set();child.reports.clear();
  }
  if(method==='turn/completed'&&child){
   child.ended=true;
   child.finished=params.turn?.status==='completed'&&(child.report??child.rejection)?.turn===params.turn.id;
   return;
  }
  if(!item?.id||!params.turnId)return;
  const identity=JSON.stringify([thread,params.turnId,item.id]);
  if(method==='item/started'&&item.type==='commandExecution'){
   if(child?.source&&directCommand(item.command)==='/bin/cat '+child.source.file
    &&(child.ended||!reread(child)))return;
   commands.set(identity,item.command);
   return;
  }
  if(method!=='item/completed')return;
  if(thread===parent&&item.type==='subAgentActivity'&&item.kind==='started'){
   if(assigned.has(item.agentThreadId))return;
   assigned.add(item.agentThreadId);
   // 重交只更换交件，不释放已占用的线程名。恢复后可能已跳过若干序号。
   if(typeof item.agentPath!=='string')return;
   const match=/^\/root\/(.+)_readback(?:__retry_([2-9]|[1-9][0-9]+))?$/.exec(item.agentPath);
   if(!match)return;
   const phase=phases.get(match[1]),attempt=Number(match[2]??1);
   if(!phase?.delivery||!Number.isSafeInteger(attempt)||attempt<=phase.attempt
    ||!uuid.test(item.agentThreadId)||item.agentThreadId===parent)return;
   const state={phase,source:phase.source,reads:new Map(),queries:new Set(),reports:new Map()};
   phase.source=undefined;
   phase.attempt=attempt;
   phase.child=state;
   children.set(item.agentThreadId,state);
   return;
  }
  if(item.type==='commandExecution'){
   const started=commands.get(identity);
   commands.delete(identity);
   if(!started||item.command!==started||item.cwd!==workspace||item.status!=='completed'||item.exitCode!==0
    ||typeof item.aggregatedOutput!=='string'||!item.aggregatedOutput.trim()||item.source==='userShell')return;
   const command=directCommand(item.command);
   const read=/^\/bin\/cat (evidence\/[\w./-]+\.json)$/.exec(command);
   if(read){
    const {hash}=original(workspace,read[1]);
    if(sha(item.aggregatedOutput)!==hash)return;
    if(child?.source?.file===read[1]){
     if(!child.ended&&!child.report&&!child.rejection&&hash===child.source.hash&&reread(child)){
      child.queries.add(child.source.query);
     }
    }else (child?.reads??parentReads).set(read[1],hash);
   }else if(child&&upstream(command,resources?.device_binding)){
    child.queries.add(sha(item.aggregatedOutput.trim()));
   }
   return;
  }
  if(child&&item.type==='fileChange'&&item.status==='completed'){
   for(const change of item.changes){
    const file=path.relative(workspace,path.resolve(workspace,change.path));
    if(change.kind?.type!=='add'||!file.startsWith('evidence/')||!file.endsWith('.json')||reportPaths.has(file))continue;
    reportPaths.add(file);
    if(child.queries.size)child.reports.set(file,original(workspace,file).hash);
   }
   return;
  }
  const data=facts(item);
  if(!data)return;
  if(child&&(data.verdict==='FAIL'||data.verdict==='UNKNOWN')){
   const phase=child.phase;
   need(phase.child===child&&data.phase===phase.key&&equal(data.files,phase.files)
    &&equal(Object.keys(data).sort(),['activity','field','files','phase','verdict'])
    &&phase.scope.includes(data.activity)&&typeof data.field==='string');
   child.report=undefined;
   child.rejection={turn:params.turnId,activity:data.activity,field:data.field,verdict:data.verdict};
   return;
  }
  need(equal(Object.keys(data).sort(),child?['files','phase','proof','verdict']:['files','phase','verdict']));
  const phase=phases.get(data.phase);
  need(phase&&data.verdict==='PASS'&&Array.isArray(data.files)&&data.files.length===phase.scope.length
   &&new Set(data.files).size===data.files.length);
  const checks=data.files.map((file,index)=>{
   const {value,hash}=original(workspace,file);
   need((child?.reads??parentReads).get(file)===hash&&value.outputs&&typeof value.outputs==='object'
    &&!Array.isArray(value.outputs));
   for(const [field,id] of Object.entries({task_id:taskId,run_id:runId,activity_key:phase.scope[index]}))
    need(!Object.hasOwn(value,field)||value[field]===id);
   return hash;
  });
  need(new Set(checks).size===checks.length);
  const row={thread,at:Date.now(),checks};
  if(!child){
   phase.delivery=row;phase.files=data.files;phase.child=undefined;phase.source=undefined;
   return;
  }
  need(!child.rejection&&child===phase.child&&equal(data.files,phase.files)&&equal(phase.delivery.checks,checks));
  const {value,hash}=original(workspace,data.proof);
  need(!checks.includes(hash)&&child.reports.get(data.proof)===hash&&value.task_id===taskId&&value.run_id===runId
   &&value.phase===phase.key&&value.verdict==='PASS'&&equal(value.checks,checks)&&child.queries.has(value.query_sha256)
   &&!checks.includes(value.query_sha256)&&value.query_sha256!==hash
   &&typeof value.assessment==='string'&&value.assessment.trim());
  child.report={turn:params.turnId,file:data.proof,row:{...row,proof:hash,query:value.query_sha256}};
 }
 return {
  observe(parent,message){
   try{observe(parent,message);}
   catch{
    const child=children.get(message.params?.threadId);
    if(child)child.report=undefined;
    else for(const phase of phases.values())phase.delivery=undefined;
   }
  },
  beginRead(key,thread){
   const phase=phases.get(key),delivery=phase?.delivery,child=phase?.child;
   const dir=path.join(workspace,'evidence');
   function check(){
    need(delivery&&delivery.thread===thread&&phase.delivery===delivery&&!phase.source
     &&phase.child===child&&(!child||child.ended)
     &&fs.realpathSync(dir)===dir&&fs.lstatSync(dir).isDirectory()
     &&phase.files.every((file,i)=>original(workspace,file).hash===delivery.checks[i]));
   }
   check();
   return {check,record(rows,data){
    check();
    const query=sha(data),file='evidence/source-'+randomUUID()+'.json';
    const bytes=JSON.stringify({rows,query_sha256:query});
    fs.writeFileSync(path.join(workspace,file),bytes,{flag:'wx',mode:0o400});
    const hash=sha(bytes);
    need(original(workspace,file).hash===hash);
    phase.source={file,hash,query};
    return file;
   }};
  },
  take(key,stage=()=>{}){
   const phase=phases.get(key),child=phase?.child;
   if(phase?.delivery&&child?.finished&&child.rejection){
    stage('originals');
    need(phase.files.every((f,i)=>original(workspace,f).hash===phase.delivery.checks[i]));
    stage('readback',{...child.rejection,missingQuery:child.queries.size===0,attempt:phase.attempt});
    throw Error('workflow_parent_phase_evidence_invalid');
   }
   if(!phase?.delivery)stage('delivery');
   else if(!child)stage('binding');
   else if(!child.report){
    if(!phase.files.every((f,i)=>child.reads.get(f)===phase.delivery.checks[i]))stage('reread');
    else stage(child.queries.size?'report':'query');
   }else if(!child.finished)stage('completion');
   need(phase?.delivery&&child?.finished&&child.report);
   stage('originals');
   const {row,file}=child.report;
   need(phase.files.every((f,i)=>original(workspace,f).hash===row.checks[i])&&original(workspace,file).hash===row.proof);
   if(child.source?.query===row.query)need(original(workspace,child.source.file).hash===child.source.hash);
   return {delivery:phase.delivery,readback:row};
  }
 };
}
