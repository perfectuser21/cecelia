import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

const fail=()=>Error('activity_owner_lost');
const equalToken=(a,b)=>typeof a==='string'&&/^[a-f0-9]{64}$/.test(a)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const frame=(socket,receive)=>{
 let buffer='';socket.setEncoding('utf8');
 socket.on('data',chunk=>{
  buffer+=chunk;if(Buffer.byteLength(buffer)>8192){socket.destroy();return;}
  let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
   try{receive(JSON.parse(line));}catch{socket.destroy();return;}}
 });
};
const send=(socket,value)=>socket.write(JSON.stringify(value)+'\n');

export async function openActivityOwnerChannel({directory,identity,assertOwner}) {
 if(!path.isAbsolute(directory??'') || !identity || typeof assertOwner!=='function')throw fail();
 const st=fs.lstatSync(directory);
 if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)!==0)throw fail();
 const socketDirectory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'aown-')));
 const socketPath=path.join(socketDirectory,'s'),token=randomBytes(32).toString('hex');
 if(Buffer.byteLength(socketPath)>100){fs.rmdirSync(socketDirectory);throw fail();}
 const peers=new Set();let authenticated=false,closing=false;
 const server=net.createServer(socket=>{
  peers.add(socket);socket.on('error',()=>{});socket.once('close',()=>peers.delete(socket));
  let ready=false,chain=Promise.resolve();
  frame(socket,value=>{
   chain=chain.then(async()=>{
    if(closing||!value||typeof value.id!=='string'||value.id.length>80)throw fail();
    if(!ready){
     if(authenticated||value.op!=='hello'||!equalToken(value.token,token)||!isDeepStrictEqual(value.identity,identity))throw fail();
     ready=true;authenticated=true;send(socket,{id:value.id,ok:true});return;
    }
    if(value.op!=='check'||Object.keys(value).sort().join(',')!=='id,op')throw fail();
    await assertOwner();if(closing)throw fail();send(socket,{id:value.id,ok:true});
   }).catch(()=>socket.destroy());
  });
 });
 try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,()=>{server.removeListener('error',reject);resolve();});});}
 catch(error){fs.rmdirSync(socketDirectory);throw error;}
 fs.chmodSync(socketPath,0o600);
 return {descriptor:{socketPath,token},async close(){
  if(closing)return;closing=true;for(const socket of peers)socket.destroy();
  await new Promise(resolve=>server.close(()=>resolve()));fs.rmdirSync(socketDirectory);
 }};
}

export async function connectActivityOwnerChannel(descriptor,identity,{heartbeatMs=1000,timeoutMs=3000}={}) {
 if(!path.isAbsolute(descriptor?.socketPath??'')||!/^[a-f0-9]{64}$/.test(descriptor?.token??'')||!identity)throw fail();
 const socket=net.createConnection(descriptor.socketPath),controller=new AbortController(),pending=new Map();
 let timer,closed=false;
 function stop(){
  if(closed)return;closed=true;clearInterval(timer);controller.abort();socket.destroy();
  for(const entry of pending.values())entry.reject(fail());pending.clear();
 }
 socket.on('error',stop);socket.on('close',stop);
 frame(socket,value=>{
  const entry=pending.get(value?.id);if(!entry||value.ok!==true||Object.keys(value).sort().join(',')!=='id,ok'){stop();return;}
  pending.delete(value.id);entry.resolve();
 });
 function request(value){
  if(closed)return Promise.reject(fail());
  const id=randomUUID();
  return new Promise((resolve,reject)=>{
   const timeout=setTimeout(()=>{pending.delete(id);stop();reject(fail());},timeoutMs);
   pending.set(id,{resolve:()=>{clearTimeout(timeout);resolve();},reject:error=>{clearTimeout(timeout);reject(error);}});
   try{send(socket,{id,...value});}catch{stop();}
  });
 }
 try {
  await request({op:'hello',token:descriptor.token,identity});
  const assertOwner=async()=>{await request({op:'check'});if(controller.signal.aborted)throw fail();};
  timer=setInterval(()=>{void assertOwner().catch(stop);},heartbeatMs);timer.unref();
  return {assertOwner,signal:controller.signal,close:stop};
 }catch{stop();throw fail();}
}
