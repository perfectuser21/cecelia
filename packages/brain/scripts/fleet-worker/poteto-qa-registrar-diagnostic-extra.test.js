import http from 'node:http';
import { expect, it, vi } from 'vitest';
import * as registrar from './poteto-qa-registrar-service.mjs';

it('重放前读取任务失败被标记为在线授权阶段',async()=>{
  const records=[];
  const replay=registrar.createRegistrationReplay({cfg:{after_merge:[]},ledger:{
    readTask:async()=>{throw Error('private-input');},readPullRequest:async()=>({})},stageStore:{},runAsQa:()=>{}});
  const server=http.createServer(registrar.createRegistrarHandler(async (_input,stage)=>replay({
    repo:'perfectuser21/cecelia',proposals:[],task_id:'private-input'},stage),null,
    {audit:record=>records.push(record)}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const result=await fetch('http://127.0.0.1:'+server.address().port+'/v1/register',{method:'POST',body:'{}'});
    expect(result.status).toBe(409);
    expect(records).toEqual([{stage:'LIVE_AUTHORITY',outcome:'REJECTED'}]);
    expect(JSON.stringify(records)).not.toContain('private-input');
  } finally {await new Promise(resolve=>server.close(resolve));}
});

it('并发忙态和请求超限记录固定审计且保留原响应',async()=>{
  const records=[];
  let started;
  const begun=new Promise(resolve=>{started=resolve;});
  let release;
  const blocked=new Promise(resolve=>{release=resolve;});
  const server=http.createServer(registrar.createRegistrarHandler(async()=>{started();await blocked;return {status:'registered'};},null,
    {audit:record=>records.push(record)}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const url='http://127.0.0.1:'+server.address().port+'/v1/register';
    const first=fetch(url,{method:'POST',body:'{}'});
    await begun;
    const busy=await fetch(url,{method:'POST',body:'private-busy'});
    expect(busy.status).toBe(429);
    expect(await busy.json()).toEqual({error:'qa_registrar_busy'});
    release();await first;
    const large=await fetch(url,{method:'POST',body:'private-large'.repeat(40000)});
    expect(large.status).toBe(413);
    expect(await large.json()).toEqual({error:'qa_registrar_request_too_large'});
    expect(records).toEqual([{stage:'BUSY',outcome:'REJECTED'},{stage:'REQUEST_SIZE',outcome:'REJECTED'}]);
    expect(JSON.stringify(records)).not.toContain('private-');
  } finally {release();await new Promise(resolve=>server.close(resolve));}
});

it('忙态和超限审计失败时状态与响应不变',async()=>{
  const stderr=vi.spyOn(process.stderr,'write').mockImplementation(()=>true);
  let release,started;
  const begun=new Promise(resolve=>{started=resolve;});
  const blocked=new Promise(resolve=>{release=resolve;});
  const server=http.createServer(registrar.createRegistrarHandler(async()=>{started();await blocked;return {};},null,
    {audit:()=>{throw Error('private-audit');}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const url='http://127.0.0.1:'+server.address().port+'/v1/register';
    const first=fetch(url,{method:'POST',body:'{}'});await begun;
    const busy=await fetch(url,{method:'POST',body:'{}'});
    expect(busy.status).toBe(429);expect(await busy.json()).toEqual({error:'qa_registrar_busy'});
    release();await first;
    const large=await fetch(url,{method:'POST',body:'x'.repeat(360001)});
    expect(large.status).toBe(413);expect(await large.json()).toEqual({error:'qa_registrar_request_too_large'});
    expect(stderr.mock.calls.flat().join('')).not.toContain('private-audit');
  } finally {release();stderr.mockRestore();await new Promise(resolve=>server.close(resolve));}
});
