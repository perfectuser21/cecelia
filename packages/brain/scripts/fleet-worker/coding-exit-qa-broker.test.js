import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCodingExitQaBroker } from './coding-exit-qa-broker.mjs';

const token = randomBytes(32).toString('hex');
const controlToken = randomBytes(32).toString('hex');
const identity = { task_id: randomUUID(), run_id: randomUUID(), repo: 'perfectuser21/zenithjoy-toonflow',
  branch: 'cp-qa-fixture', machine_id: 'us-mac-m4', account_id: 'team6' };
const other = scenario => ({ ...identity, task_id: randomUUID(), run_id: randomUUID(), scenario });
let dir, broker;
async function open(cases = [{ ...identity, scenario:'positive' }]) {
  dir = await mkdtemp(join(tmpdir(), 'coding-exit-broker-'));
  broker = await startCodingExitQaBroker({ workerSocket:join(dir,'worker.sock'), controlSocket:join(dir,'control.sock'),
    token, controlToken, cases });
  return broker;
}
const send = (socketPath, path, auth, body, prefix = 'Bearer ') => new Promise((resolve, reject) => {
  const bytes = Buffer.from(JSON.stringify(body));
  const req = request({ socketPath, method:'POST', path,
    headers:{ authorization:prefix+auth, 'content-type':'application/json', 'content-length':bytes.length } }, res => {
    const chunks=[]; res.on('data',chunk=>chunks.push(chunk)); res.on('end',()=>resolve({ status:res.statusCode,
      body:JSON.parse(Buffer.concat(chunks).toString()) }));
  });
  req.on('error',reject); req.end(bytes);
});
afterEach(async () => { if (broker) await broker.close(); if (dir) await rm(dir,{recursive:true,force:true}); broker=undefined; dir=undefined; });

describe('隔离 Fleet broker', () => {
  it('固定身份与新 nonce 获得真实 HMAC，私有控制 socket 记录观察', async () => {
    const b=await open(), nonce=randomUUID(), req={ ...identity, request_nonce:nonce };
    const response=await send(b.workerSocket,'/coding/runs/inspect',token,req);
    expect(response.status).toBe(200);
    expect(response.body.receipt).toMatchObject({ ...req, schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null });
    expect(response.body.signature).toBe(createHmac('sha256',token).update(JSON.stringify(response.body.receipt)).digest('hex'));
    const audit=await send(b.controlSocket,'/audit',controlToken,{});
    expect(audit.status).toBe(200);
    expect(audit.body.cases[identity.run_id]).toMatchObject({ inspect_count:1,launch_count:0 });
    expect(audit.body.cases[identity.run_id].receipt_sha256).toMatch(/^[a-f0-9]{64}$/);
  });
  it('拒绝错误鉴权、非固定身份、重复 nonce 和任何启动请求', async () => {
    const b=await open(), req={ ...identity,request_nonce:randomUUID() };
    expect((await send(b.workerSocket,'/coding/runs/inspect','x',req)).status).toBe(401);
    expect((await send(b.workerSocket,'/coding/runs/inspect',token,req,'')).status).toBe(401);
    expect((await send(b.workerSocket,'/coding/runs/inspect',token,{...req,repo:'other/repo'})).status).toBe(400);
    expect((await send(b.workerSocket,'/coding/runs/inspect',token,req)).status).toBe(200);
    expect((await send(b.workerSocket,'/coding/runs/inspect',token,req)).status).toBe(409);
    expect((await send(b.workerSocket,'/coding/runs/start',token,req)).status).toBe(405);
    expect((await send(b.controlSocket,'/audit',token,{})).status).toBe(401);
    expect((await send(b.controlSocket,'/audit',controlToken,{},'')).status).toBe(401);
  });
  it('运行中、伪签名与错运行回执各自构造且隔离记录', async () => {
    const cases=['running','bad_signature','wrong_run'].map(other), b=await open(cases);
    for (const item of cases) {
      const { scenario,...base }=item, res=await send(b.workerSocket,'/coding/runs/inspect',token,{...base,request_nonce:randomUUID()});
      expect(res.status).toBe(200);
      if (scenario==='running') expect(res.body.receipt.status).toBe('running');
      if (scenario==='bad_signature') expect(res.body.signature).not.toBe(createHmac('sha256',token).update(JSON.stringify(res.body.receipt)).digest('hex'));
      if (scenario==='wrong_run') expect(res.body.receipt.run_id).not.toBe(item.run_id);
    }
    const audit=await send(b.controlSocket,'/audit',controlToken,{});
    for (const item of cases) expect(audit.body.cases[item.run_id].inspect_count).toBe(1);
  });
  it('鉴权前记录任意启动请求，包括无凭据和未知运行',async()=>{
    const b=await open();
    expect((await send(b.workerSocket,'/coding/runs/start','',{})).status).toBe(405);
    expect((await send(b.workerSocket,'/coding/runs/start','x',{run_id:randomUUID()})).status).toBe(405);
    const malformed=await new Promise((resolve,reject)=>{
      const req=request({socketPath:b.workerSocket,method:'GET',path:'/coding/runs/start'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
      req.on('error',reject);req.end('{bad json');
    });
    expect(malformed).toBe(405);
    const audit=await send(b.controlSocket,'/audit',controlToken,{});
    expect(audit.body.start_count).toBe(3);
  });
});
