import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { chmod, lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const { handleCodingRequest } = createRequire(import.meta.url)('./coding-http.cjs');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const secret = /^[a-f0-9]{64}$/;
const fields = ['task_id','run_id','repo','branch','machine_id','account_id'];
const scenarios = ['positive','running','bad_signature','wrong_run'];
const fail = reason => { throw Error('coding_exit_qa_broker_' + reason); };
const safePath = value => typeof value === 'string' && value.startsWith('/') && !value.includes('..') && value.endsWith('.sock');
const sameSecret = (actual, expected) => {
  const value = Buffer.from(actual ?? ''), target = Buffer.from(expected);
  return value.length === target.length && timingSafeEqual(value,target);
};
const authorized = (header, expected) => typeof header === 'string'
  && header.startsWith('Bearer ') && sameSecret(header.slice(7), expected);
function readJson(request) {
  return new Promise((resolve,reject) => {
    const parts=[]; let size=0;
    request.on('data', chunk => { size+=chunk.length; if (size > 4096) request.destroy(); else parts.push(chunk); });
    request.on('error',reject);
    request.on('end',() => { try { resolve(JSON.parse(Buffer.concat(parts).toString())); } catch { reject(Error('json')); } });
  });
}
function send(response, status, body) {
  if (response.destroyed) return;
  const bytes=Buffer.from(JSON.stringify(body));
  response.writeHead(status, { 'content-type':'application/json', 'content-length':bytes.length });
  response.end(bytes);
}
async function absent(path) {
  try { await lstat(path); return false; } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}
function validateCases(cases) {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 4) fail('cases_invalid');
  const ids=new Set(), kinds=new Set();
  for (const row of cases) {
    if (!row || Object.keys(row).sort().join(',') !== [...fields,'scenario'].sort().join(',')
      || !uuid.test(row.task_id ?? '') || !uuid.test(row.run_id ?? '') || ids.has(row.run_id) || kinds.has(row.scenario)
      || row.repo !== 'perfectuser21/zenithjoy-toonflow' || !/^cp-[a-zA-Z0-9_-]{1,120}$/.test(row.branch ?? '')
      || row.machine_id !== 'us-mac-m4' || row.account_id !== 'team6' || !scenarios.includes(row.scenario)) fail('cases_invalid');
    ids.add(row.run_id); kinds.add(row.scenario);
  }
}
export async function startCodingExitQaBroker({ workerSocket, controlSocket, token, controlToken, cases }) {
  if (!safePath(workerSocket) || !safePath(controlSocket) || workerSocket === controlSocket
    || !secret.test(token ?? '') || !secret.test(controlToken ?? '') || token === controlToken) fail('configuration_invalid');
  validateCases(cases);
  if (!await absent(workerSocket) || !await absent(controlSocket)) fail('socket_exists');
  const indexed=new Map(cases.map(row => [row.run_id,Object.freeze({ ...row })]));
  const ledger=new Map(cases.map(row => [row.run_id,{ inspect_count:0,launch_count:0,receipt_sha256:null,request:null,envelope:null }]));
  const nonces=new Set();
  let startCount=0;
  const worker=createServer(async (req,res) => {
    if (req.url === '/coding/runs/start') {
      startCount++;
      return send(res,405,{ error:'method_not_allowed' });
    }
    if (!authorized(req.headers.authorization,token)) return send(res,401,{ error:'unauthorized' });
    if (req.method !== 'POST') return send(res,405,{ error:'method_not_allowed' });
    let input; try { input=await readJson(req); } catch { return send(res,400,{ error:'coding_identity_invalid' }); }
    const row=indexed.get(input?.run_id);
    if (req.url !== '/coding/runs/inspect') return send(res,405,{ error:'method_not_allowed' });
    if (!row || Object.keys(input).sort().join(',') !== [...fields,'request_nonce'].sort().join(',')
      || !fields.every(key => input[key] === row[key]) || !uuid.test(input.request_nonce ?? '')) return send(res,400,{ error:'coding_identity_invalid' });
    if (nonces.has(input.request_nonce)) return send(res,409,{ error:'nonce_reused' });
    nonces.add(input.request_nonce);
    const entry=ledger.get(row.run_id); entry.inspect_count++;
    let status, body;
    await handleCodingRequest(req,res,{ readJson:async()=>input, writeJson:(_res,code,value)=>{status=code;body=value;},
      token, machineId:'us-mac-m4', action:'inspect',
      runner:{ inspect:async()=> row.scenario === 'running' ? {status:'running'} : {status:'exited',exit_code:1,signal:null} } });
    if (status !== 200 || !body?.receipt || !body.signature) return send(res,503,{error:'coding_runner_unavailable'});
    if (row.scenario === 'bad_signature') body.signature='0'.repeat(64);
    if (row.scenario === 'wrong_run') {
      body.receipt.run_id=randomUUID();
      body.signature=createHmac('sha256',token).update(JSON.stringify(body.receipt)).digest('hex');
    }
    entry.receipt_sha256=createHash('sha256').update(JSON.stringify(body)).digest('hex');
    entry.request={ ...input };
    entry.envelope=structuredClone(body);
    send(res,status,body);
  });
  const control=createServer(async (req,res) => {
    if (!authorized(req.headers.authorization,controlToken)) return send(res,401,{error:'unauthorized'});
    if (req.method !== 'POST' || req.url !== '/audit') return send(res,405,{error:'method_not_allowed'});
    let input; try { input=await readJson(req); } catch { return send(res,400,{error:'invalid'}); }
    if (!input || Object.keys(input).length) return send(res,400,{error:'invalid'});
    const positive=cases.find(row => row.scenario === 'positive');
    let preflight=null;
    if (positive) {
      const identity=Object.fromEntries(fields.map(key=>[key,positive[key]]));
      identity.request_nonce=randomUUID();
      let status, envelope;
      await handleCodingRequest({method:'POST'},res,{readJson:async()=>identity,
        writeJson:(_res,code,value)=>{status=code;envelope=value;}, token,machineId:'us-mac-m4',action:'inspect',
        runner:{inspect:async()=>({status:'exited',exit_code:1,signal:null})}});
      if (status !== 200 || !envelope) return send(res,503,{error:'preflight_failed'});
      preflight={request:identity,envelope};
    }
    send(res,200,{ cases:Object.fromEntries([...ledger].map(([id,value])=>[id,{...value}])),preflight,start_count:startCount });
  });
  const listen=(server,path)=>new Promise((resolve,reject)=>{ server.once('error',reject); server.listen(path,()=>{server.removeListener('error',reject);resolve();}); });
  try { await listen(worker,workerSocket); await chmod(workerSocket,0o777); await listen(control,controlSocket); await chmod(controlSocket,0o600); }
  catch (error) { await Promise.allSettled([worker,control].map(server=>new Promise(resolve=>server.close(resolve)))); throw error; }
  const close=()=>Promise.all([worker,control].map(server=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))));
  return Object.freeze({ workerSocket,controlSocket,close });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.platform!=='linux' || !existsSync('/.dockerenv')
    || Object.values(networkInterfaces()).flat().some(item=>item && !item.internal)) fail('environment_invalid');
  const reader=createInterface({input:process.stdin,crlfDelay:Infinity});
  const next=await reader[Symbol.asyncIterator]().next();
  const raw=next.value ?? '';
  if (raw.length>16384) fail('input_too_large');
  const input=JSON.parse(raw);
  if (!input || Object.keys(input).sort().join(',')!=='cases,control_socket,control_token,token,worker_socket'
    || input.worker_socket!=='/run/qa-fleet/worker.sock' || input.control_socket!=='/run/qa-control/control.sock') fail('configuration_invalid');
  const broker=await startCodingExitQaBroker({ workerSocket:input.worker_socket,controlSocket:input.control_socket,
    token:input.token,controlToken:input.control_token,cases:input.cases });
  console.log(JSON.stringify({status:'ready'}));
  const close=async()=>{ await broker.close(); process.exit(0); };
  process.once('SIGTERM',close); process.once('SIGINT',close);
}
