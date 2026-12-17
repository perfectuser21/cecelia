import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAuditWriter, createRegistrarHandler } from './poteto-qa-registrar-service.mjs';

async function checkHttp(audit) {
  let start,release;
  const started=new Promise(resolve=>{start=resolve;});
  const blocked=new Promise(resolve=>{release=resolve;});
  const server=http.createServer(createRegistrarHandler(async()=>{
    start();await blocked;return {status:'registered'};
  },null,{audit}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const url='http://127.0.0.1:'+server.address().port+'/v1/register';
    const first=fetch(url,{method:'POST',body:'{}'});
    await started;
    const busy=await fetch(url,{method:'POST',body:'http-input-sentinel'});
    expect(busy.status).toBe(429);
    expect(await busy.json()).toEqual({error:'qa_registrar_busy'});
    release();
    const success=await first;
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({status:'registered'});
    const large=await fetch(url,{method:'POST',body:'size-input-sentinel'.repeat(20000)});
    expect(large.status).toBe(413);
    expect(await large.json()).toEqual({error:'qa_registrar_request_too_large'});
  } finally {release();await new Promise(resolve=>server.close(resolve));}
}

it('真实 HTTP 的忙态及超限只写受限审计文件，不记录请求内容',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qa-http-audit-'));
  try {
    const file=path.join(dir,'events');
    const writer=createAuditWriter(file,{ownerUid:process.getuid(),ensureParents:()=>{}});
    await checkHttp(writer);
    expect(fs.statSync(file).mode&0o777).toBe(0o600);
    const contents=fs.readFileSync(file,'utf8');
    const records=contents.trim().split('\n').map(line=>JSON.parse(line));
    expect(records.map(({stage,outcome})=>({stage,outcome}))).toEqual([
      {stage:'BUSY',outcome:'REJECTED'},{stage:'REQUEST_SIZE',outcome:'REJECTED'}]);
    expect(contents).not.toContain('input-sentinel');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

it('审计路径为符号链接时不写目标，忙态及超限响应不变',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qa-http-audit-'));
  const stderr=vi.spyOn(process.stderr,'write').mockImplementation(()=>true);
  try {
    const file=path.join(dir,'events'),target=path.join(dir,'target');
    fs.writeFileSync(target,'unchanged',{mode:0o600});
    fs.symlinkSync(target,file);
    const writer=createAuditWriter(file,{ownerUid:process.getuid(),ensureParents:()=>{}});
    await checkHttp(writer);
    expect(fs.readFileSync(target,'utf8')).toBe('unchanged');
    expect(stderr.mock.calls.flat().join('')).not.toContain('input-sentinel');
  } finally {stderr.mockRestore();fs.rmSync(dir,{recursive:true,force:true});}
});

it('只允许结果核对阶段记录受限诊断，拒绝跨阶段字段和非法退出码',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qa-result-audit-'));
  try {
    const file=path.join(dir,'events');
    const audit=createAuditWriter(file,{ownerUid:process.getuid(),ensureParents:()=>{}});
    const record={stage:'RESULT_VERIFY',outcome:'REJECTED',failure:'HEAD',case_index:0,
      base_exit:1,head_exit:1,extra:'private-data'};
    audit(record);
    audit({...record,stage:'SAVE'});
    audit({...record,head_exit:'private-data'});
    audit({...record,failure:'private-data'});
    const contents=fs.readFileSync(file,'utf8');
    expect(contents).not.toContain('private-data');
    const [first,...others]=contents.trim().split('\n').map(line=>JSON.parse(line));
    expect(first).toMatchObject({failure:'HEAD',case_index:0,base_exit:1,head_exit:1});
    for(const row of others)expect(Object.keys(row).sort()).toEqual(['event_id','outcome','stage','time']);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

it('受限审计不能把符合要求的结果或互相矛盾的退出码标为候选失败',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qa-result-side-'));
  try {
    const file=path.join(dir,'events');
    const write=createAuditWriter(file,{ownerUid:process.getuid(),ensureParents:()=>{}});
    for(const [base_exit,head_exit,failure] of [[1,0,'HEAD'],[0,0,'HEAD'],[1,1,'BASE'],[0,1,'BASE'],[1,1,'BOTH']]){
      write({stage:'RESULT_VERIFY',outcome:'REJECTED',case_index:0,base_exit,head_exit,failure});
    }
    const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    expect(rows).toHaveLength(5);
    for(const row of rows)expect(Object.keys(row).sort()).toEqual(['event_id','outcome','stage','time']);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
