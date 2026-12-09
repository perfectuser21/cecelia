import net from 'node:net';
import {lstat, mkdir, mkdtemp, open, readFile, realpath, rm, unlink} from 'node:fs/promises';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {once} from 'node:events';
import {durableWrite} from '../../src/orchestrator/activity-supervisor.js';
import {maxPngBytes} from './registered-image.mjs';

const maxRequest = 1024;
const maxResponse = 16 * 1024 * 1024;
const dumpFile = '/sdcard/window.xml';
export const nativeAdbReceiptDirectory='native-adb-receipts';
export const nativeAdbControlJournal='native-adb-control.jsonl';
const readServices = new Set([
  'screencap -p', "screencap '-p'",
  'cat ' + dumpFile, "cat '" + dumpFile + "'",
  'uiautomator dump ' + dumpFile, 'uiautomator dump --compressed ' + dumpFile,
  'uiautomator dump /dev/tty', 'uiautomator dump --compressed /dev/tty',
]);
const inputOperation = /^input (?:tap [0-9]{1,4} [0-9]{1,4}|swipe [0-9]{1,4} [0-9]{1,4} [0-9]{1,4} [0-9]{1,4} (?:[1-9][0-9]{0,2}|1000)|keyevent (?:4|KEYCODE_BACK))$/;
export const delegatedAdbTool={
  name:'activity_adb',
  description:'Run one ADB command on the device bound to this Activity: uiautomator dump /dev/tty, screencap -p, input tap, input swipe, or input keyevent 4.',
  inputSchema:{type:'object',properties:{command:{type:'string',maxLength:128}},required:['command'],additionalProperties:false},
};
function classify(operation) {
  const matched = operation.match(/^(exec|shell(?:,v2(?:,TERM=[A-Za-z0-9_-]{1,32})?,raw)?):(.+)$/);
  if (!matched) return null;
  const [,service,command]=matched;
  if(readServices.has(command))return {command,control:false,shellV2:service.startsWith('shell,v2')};
  if(service.startsWith('shell,v2')&&inputOperation.test(command))return {command,control:true,shellV2:true};
  return null;
}

function parseResponse(body,shellV2){
  if(body.subarray(0,4).toString()!=='OKAY')return null;
  const payload=body.subarray(4);
  if(!shellV2)return {stdout:payload};
  const stdout=[];
  for(let offset=0;offset+5<=payload.length;){
    const type=payload[offset],size=payload.readUInt32LE(offset+1),end=offset+5+size;
    if(end>payload.length)return null;
    if(type===3){
      if(size!==1||end!==payload.length)return null;
      return {stdout:Buffer.concat(stdout),exitCode:payload[offset+5]};
    }
    if(type===1)stdout.push(payload.subarray(offset+5,end));
    else if(type!==2)return null;
    offset=end;
  }
  return null;
}

function observation(response){
  if(!response||response.exitCode!==undefined&&response.exitCode!==0)return null;
  const {stdout}=response;
  if(stdout.subarray(0,8).toString('hex')==='89504e470d0a1a0a')
    return stdout.subarray(-8,-4).toString()==='IEND'?{format:'png',bytes:stdout}:null;
  const text=new TextDecoder('utf-8',{fatal:true}).decode(stdout);
  const xml=text.match(/(?:<\?xml[^?]*\?>\s*)?<hierarchy\b[\s\S]*?<\/hierarchy>/);
  return xml?{format:'xml',bytes:Buffer.from(xml[0])}:null;
}
const packet = value => Buffer.from(Buffer.byteLength(value).toString(16).padStart(4, '0') + value);

function reader(socket) {
  const source = socket[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  async function read(length) {
    while (buffered.length < length) {
      const {done, value} = await source.next();
      if (done) throw Error('activity_adb_truncated');
      buffered = Buffer.concat([buffered, value]);
    }
    const result = buffered.subarray(0, length);
    buffered = buffered.subarray(length);
    return result;
  }
  return {
    read,
    async request() {
      const header = (await read(4)).toString('ascii');
      const length = Number.parseInt(header, 16);
      if (!/^[0-9a-f]{4}$/i.test(header) || length < 1 || length > maxRequest) throw Error('activity_adb_frame');
      const text = (await read(length)).toString('latin1');
      if (!/^[ -~]+$/.test(text)) throw Error('activity_adb_frame');
      return text;
    },
    async *remaining() {
      if (buffered.length) yield buffered;
      for (;;) {
        const {done, value} = await source.next();
        if (done) return;
        yield value;
      }
    },
  };
}

export async function openActivityAdb({socketPath, port, serial, deadlineMs, authorize, control, recordObservation, withOperation}) {
  if (!path.isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 100
      || !Number.isInteger(port) || port < 1 || port > 65535
      || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(serial)
      || !Number.isSafeInteger(deadlineMs) || deadlineMs <= Date.now() || typeof authorize !== 'function')
    throw Error('activity_adb_binding');
  const dir = await lstat(path.dirname(socketPath));
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o077) throw Error('activity_adb_socket_directory');

  if(control!==undefined&&typeof control?.record!=='function')throw Error('activity_adb_control_journal');
  if(recordObservation!==undefined&&typeof recordObservation!=='function')throw Error('activity_adb_capture_invalid');
  if(withOperation!==undefined&&typeof withOperation!=='function')throw Error('activity_adb_operation_guard');
  const clients = new Set();
  const selected = 'host:transport:' + serial;
  const nativeTransport = 'host:tport:serial:' + serial;
  const features = 'host-serial:' + serial + ':features';
  let running = false;
  let closed = false, observed = false, unresolved = false, pendingControl = false, sequence=0, boundTransport, dumped=false;
  const allowed = async () => !closed && Date.now() < deadlineMs && await authorize() === true;
  const reject = socket => {
    if (!socket.destroyed) socket.end(Buffer.concat([Buffer.from('FAIL'), packet('Activity ADB request denied')]));
  };
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => clients.delete(socket));
    socket.setTimeout(Math.min(120000, Math.max(1, deadlineMs - Date.now())), () => socket.destroy());
    void handle(socket).catch(() => reject(socket));
  });

  async function handle(client) {
    const input = reader(client);
    const service = await input.request();
    if (service === 'host:version' && !closed && Date.now()<deadlineMs)
      return client.end(Buffer.concat([Buffer.from('OKAY'), packet('0029')]));
    if (![selected, nativeTransport, features].includes(service) || withOperation && service===selected)
      return reject(client);
    if (running || !await allowed() || running) return reject(client);
    let operation, request;
    const allowedOperation=()=>request&&(!request.control||control&&observed&&!unresolved)
      &&(!request.command.startsWith('cat ')||dumped);
    if (service === selected) {
      client.write('OKAY');
      operation = await input.request();
      request=classify(operation);
      if (!allowedOperation()) return reject(client);
    }
    if (running || !await allowed() || running) return reject(client);
    running = true;
    let remote;
    const perform=async()=>{
      remote = net.connect(port, '127.0.0.1');
      client.once('close', () => remote.destroy());
      remote.setTimeout(Math.min(120000, Math.max(1, deadlineMs - Date.now())), () => remote.destroy());
      await once(remote, 'connect');
      if (!await allowed()) return null;
      const output = reader(remote);
      remote.write(packet(service));
      if (operation || service === nativeTransport) {
        const status = await output.read(4);
        if (status.toString() !== 'OKAY' || !await allowed()) return null;
        if (service === nativeTransport) {
          const transportId = await output.read(8);
          if(boundTransport&&!boundTransport.equals(transportId)){
            unresolved=true;
            return null;
          }
          boundTransport=transportId;
          client.write(Buffer.concat([status, transportId]));
          operation = await input.request();
          request=classify(operation);
          if (!allowedOperation()) return null;
        }
        if (!allowedOperation() || !await allowed()) return null;
        if(request.control){
          observed=false;
          pendingControl=true;
          unresolved=true;
          await control.record({sequence:++sequence,state:'attempted',operation:request.command,at_ms:Date.now()});
          if(!await allowed())return null;
        }else if(control) observed=false;
        dumped=false;
        remote.write(packet(operation));
      }
      let received=0;
      async function* boundedResponse() {
        for await (const data of output.remaining()) {
          received+=data.length;
          if(received>maxResponse)throw Error('activity_adb_response_limit');
          yield data;
        }
      }
      const pieces=[];
      for await(const data of boundedResponse())pieces.push(data);
      const reply=Buffer.concat(pieces);
      if(!request)return reply;
      const response=parseResponse(reply,request.shellV2);
      if(request.control){
        if(!response||response.exitCode===undefined)return null;
        await control.record({sequence,state:'terminal',operation:request.command,exit_code:response.exitCode,at_ms:Date.now()});
        pendingControl=false;
        unresolved=false;
      }else{
        dumped=request.command.startsWith('uiautomator dump ')&&request.command.endsWith(dumpFile)
          &&response?.exitCode===0&&/dumped to:\s*\/sdcard\/window\.xml\s*$/.test(response.stdout.toString('utf8'));
        const artifact=observation(response);
        if(artifact&&recordObservation)await recordObservation(artifact);
        observed=Boolean(artifact);
      }
      return reply;
    };
    let reply;
    try {
      reply=withOperation?await withOperation(perform):await perform();
    } finally {
      remote?.destroy();
      running = false;
    }
    // 原版 ADB 收到完整回复后会立刻发下一条请求，先释放操作锁再发回复。
    if(reply===null)return reject(client);
    client.end(reply);
  }

  server.listen(socketPath);
  await once(server, 'listening');
  const timer = setTimeout(() => { void close().catch(() => {}); }, Math.max(1, deadlineMs - Date.now()));
  timer.unref();
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const socket of clients) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await unlink(socketPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  async function execute(operation,{signal}={}) {
    const request=typeof operation==='string'&&operation.length<=maxRequest?classify(operation):null;
    if(!request) throw Error('activity_adb_operation_invalid');
    signal?.throwIfAborted();
    if(closed||Date.now()>=deadlineMs) throw Error('activity_adb_request_unconfirmed');
    const socket=net.createConnection({path:socketPath,signal});
    try {
      await once(socket,'connect',{signal});
      const input=reader(socket);
      socket.write(packet(nativeTransport));
      if((await input.read(4)).toString()!=='OKAY') throw Error('activity_adb_request_unconfirmed');
      await input.read(8);
      socket.write(packet(operation));
      const chunks=[];
      for await(const data of input.remaining()) chunks.push(data);
      const response=parseResponse(Buffer.concat(chunks),request.shellV2);
      if(!response) throw Error('activity_adb_request_unconfirmed');
      return response;
    } catch {
      signal?.throwIfAborted();
      throw Error('activity_adb_request_unconfirmed');
    } finally {
      socket.destroy();
    }
  }
  return {close,execute,hasUnconfirmedControl:()=>pendingControl};
}


export async function bindWorkerAdb({spec, hostTools, identity, context, workDir}) {
  if(!['observe','control'].includes(spec.access))throw Error('activity_adb_profile_invalid');
  const cwd=await realpath(hostTools.cwd);
  const source=await realpath(path.resolve(cwd,spec.entry));
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  if(!source.startsWith(cwd+path.sep)||digest(await readFile(source))!==hostTools.files[spec.entry])
    throw Error('activity_adb_source_unfrozen');
  const {bindActivityAdb}=await import(pathToFileURL(source).href);
  if(typeof bindActivityAdb!=='function')throw Error('activity_adb_provider_invalid');
  const {port,serial,authorize,captureObservation,recordControl,withOperation}=await bindActivityAdb({cwd,identity,context,deadlineMs:hostTools.deadline_ms,access:spec.access});
  if(typeof authorize!=='function'||await authorize()!==true)throw Error('activity_adb_lease_unverified');
  if(spec.access==='control'&&[captureObservation,recordControl,withOperation].some(callback=>typeof callback!=='function'))
    throw Error('activity_adb_control_provider_invalid');
  const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'cadb-'));
  const socketPath=path.join(dir,'adb.sock');
  const evidenceReceipt=path.join(workDir,'native-adb-observation.json');
  const controlReceipt=path.join(workDir,'native-adb-last-control.json');
  let observations=0;
  const recordObservation=captureObservation&&(async artifact=>{
    const receipt=await captureObservation({...artifact,actionName:'adb-'+identity.action_id+'-'+(++observations)});
    durableWrite(evidenceReceipt,receipt);
  });
  let channel;
  try {
    let control;
    if(spec.access==='control'){
      const journal=path.join(workDir,nativeAdbControlJournal);
      const receipts=path.join(await realpath(workDir),nativeAdbReceiptDirectory);
      const references=path.relative(cwd,receipts);
      if(path.isAbsolute(references)||references.split(path.sep).includes('..'))throw Error('activity_adb_receipt_scope');
      await mkdir(receipts,{mode:0o700});
      const file=await open(journal,'wx',0o600);
      await file.close();
      const parent=await open(workDir,'r');
      try{await parent.sync();}finally{await parent.close();}
      control={record:async event=>{
        const append=await open(journal,'a');
        try {
          await append.appendFile(JSON.stringify(event)+'\n');
          await append.sync();
        }finally{await append.close();}
        const actionName='adb-control-'+identity.action_id+'-'+event.sequence;
        await recordControl?.({...event,actionName});
        const receipt={...event,action_name:actionName};
        if(event.state==='terminal'){
          const filename=event.sequence+'.json';
          receipt.path=path.join(references,filename);
          receipt.identity=identity;
          const terminal=await open(path.join(receipts,filename),'wx',0o600);
          try{
            await terminal.writeFile(JSON.stringify(receipt));
            await terminal.sync();
          }finally{await terminal.close();}
          const directory=await open(receipts,'r');
          try{await directory.sync();}finally{await directory.close();}
        }
        durableWrite(controlReceipt,receipt);
      }};
    }
    channel=await openActivityAdb({socketPath,port,serial,deadlineMs:hostTools.deadline_ms,authorize,control,recordObservation,withOperation});
  } catch(error) {
    await rm(dir,{recursive:true,force:true});
    throw error;
  }
  return {socketPath,serial,execute:channel.execute,evidenceReceipt:recordObservation?evidenceReceipt:undefined,
    controlReceipt:spec.access==='control'?controlReceipt:undefined,hasUnconfirmedControl:channel.hasUnconfirmedControl,async close(){
    await channel.close();
    await rm(dir,{recursive:true,force:true});
  }};
}

export async function executeDelegatedAdbTool(channel,args,{signal}={}) {
  const command=args?.command;
  const trees=['uiautomator dump /dev/tty','uiautomator dump --compressed /dev/tty'];
  const tree=trees.includes(command),image=command==='screencap -p';
  if(typeof command!=='string'||Object.keys(args).length!==1||!(tree||image||inputOperation.test(command)))
    return {success:false,errorMessage:'activity_adb_operation_invalid'};
  const service=(image?'exec:':'shell,v2,raw:')+command;
  const response=await channel.execute(service,{signal});
  const exitCode=response.exitCode??0;
  if(exitCode!==0) return {success:false,errorMessage:'activity_adb_nonzero_exit'};
  const read=async file=>JSON.parse(await readFile(file,'utf8'));
  if(!tree&&!image) {
    const receipt=await read(channel.controlReceipt);
    if(receipt.state!=='terminal'||receipt.operation!==command||receipt.exit_code!==exitCode||typeof receipt.path!=='string')
      throw Error('activity_adb_receipt_unverified');
    return {success:true,structuredContent:{exit_code:exitCode,evidence_ref:receipt.path}};
  }
  const artifact=observation(response);
  if(!artifact||artifact.format!==(image?'png':'xml'))
    return {success:false,errorMessage:'activity_adb_observation_unavailable'};
  const receipt=await read(channel.evidenceReceipt);
  if(receipt.format!==artifact.format||receipt.sha256!==createHash('sha256').update(artifact.bytes).digest('hex')
    ||typeof receipt.path!=='string') throw Error('activity_adb_receipt_unverified');
  const evidence={evidence_ref:receipt.path,sha256:receipt.sha256,size:artifact.bytes.length};
  if(image&&artifact.bytes.length<=maxPngBytes)
    return {success:true,structuredContent:evidence,image:{type:'image',mimeType:'image/png',data:artifact.bytes.toString('base64')}};
  if(tree&&artifact.bytes.length<=768*1024)
    return {success:true,structuredContent:{...evidence,xml:artifact.bytes.toString('utf8')}};
  return {success:true,structuredContent:{...evidence,observation_too_large:true}};
}
