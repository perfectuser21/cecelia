import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { compileAssertion, readReviewedEnvelope, registerReviewedCases } from './poteto-qa-registrar.mjs';
import { createAuditWriter, createRegistrarHandler } from './poteto-qa-registrar-service.mjs';

const directories=[];
afterEach(()=>{for(const dir of directories.splice(0)) fs.rmSync(dir,{recursive:true,force:true});});

it('标题验收只认约定层级的可见标题，目录链接不能跳出当前仓',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pstack-reviewed-heading-'));
  directories.push(root);
  const repo=path.join(root,'repo');
  const docs=path.join(repo,'docs');
  fs.mkdirSync(docs,{recursive:true});
  fs.writeFileSync(path.join(root,'probe.cjs'),compileAssertion({kind:'markdown_heading',path:'docs/README.md',level:2,text:'Release'}));
  const run=()=>spawnSync(process.execPath,[path.join(root,'probe.cjs')],{cwd:repo}).status;
  const examples=[['~~~\n## Release\n~~~',1],['<!--\n## Release\n-->',1],['# Release',1],['## Release ##',0]];
  for(const [body,status] of examples) {
    fs.writeFileSync(path.join(docs,'README.md'),body);
    expect(run()).toBe(status);
  }
  const outside=path.join(root,'elsewhere');
  fs.renameSync(docs,outside);
  fs.symlinkSync(outside,docs);
  expect(run()).toBe(125);
});

it('补件评审绑定自己的专用公钥，签名内容变化也会被拒绝',()=>{
  const review=generateKeyPairSync('ed25519'), final=generateKeyPairSync('ed25519');
  const raw=Buffer.from(JSON.stringify({schema_version:'poteto-qa-case-review/v1'}));
  const envelope={body:raw.toString('base64url'),signature:sign(null,raw,review.privateKey).toString('base64url')};
  expect(()=>readReviewedEnvelope(envelope,final.publicKey)).toThrow('qa_registrar_review_invalid');
  expect(()=>readReviewedEnvelope({...envelope,body:Buffer.from('{}').toString('base64url')},review.publicKey)).toThrow('qa_registrar_review_invalid');
  expect(()=>readReviewedEnvelope(envelope,review.publicKey)).toThrow('qa_registrar_binding_invalid');
});

it('登记入口区分暂时不可用、判据失败和成功，以便原任务正确接续',async()=>{
  const server=http.createServer(createRegistrarHandler(async input=>{
    if(input.error)throw Error(input.error);
    return {status:'registered'};
  }));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const url='http://127.0.0.1:'+server.address().port+'/v1/register';
    for(const [error,status] of [['qa_registrar_replay_unavailable',503],['poteto_qa_ledger_read_unavailable',503],
      ['qa_registrar_maintenance',503],['qa_registrar_authority_changed',409],['qa_registrar_replay_failed',409],[null,200]]) {
      const res=await fetch(url,{method:'POST',body:JSON.stringify({error})});
      expect(res.status).toBe(status);
      await res.json();
    }
  } finally {await new Promise(resolve=>server.close(resolve));}
});

it('登记失败只向受保护审计记录固定阶段和结果，不改变外部响应或泄露原文',async()=>{
  const records=[];
  const secret='sensitive-marker-not-for-audit';
  const server=http.createServer(createRegistrarHandler(async()=>{throw Error(secret);},null,
    {audit:record=>records.push(record)}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const url='http://127.0.0.1:'+server.address().port+'/v1/register';
    const result=await fetch(url,{method:'POST',body:JSON.stringify({secret})});
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({error:'qa_registrar_registration_unconfirmed'});
    expect(records).toEqual([{stage:'REGISTER',outcome:'REJECTED'}]);
    expect(JSON.stringify(records)).not.toContain(secret);
  } finally {await new Promise(resolve=>server.close(resolve));}
});

it('真实登记入口在签名检查拒绝时只写固定阶段并保留 409',async()=>{
  const review=generateKeyPairSync('ed25519');
  const records=[];
  const server=http.createServer(createRegistrarHandler((envelope,stage)=>registerReviewedCases({
    envelope,key:review.publicKey,stage,
  }),null,{audit:record=>records.push(record)}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const result=await fetch('http://127.0.0.1:'+server.address().port+'/v1/register',{
      method:'POST',body:JSON.stringify({secret:'do-not-log'})});
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({error:'qa_registrar_registration_unconfirmed'});
    expect(records).toEqual([{stage:'REVIEW_ENVELOPE',outcome:'REJECTED'}]);
  } finally {await new Promise(resolve=>server.close(resolve));}
});

it('受保护登记拒绝后真实写入受限审计且不含请求内容',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qa-audit-entry-'));
  directories.push(dir);
  const file=path.join(dir,'events');
  const audit=createAuditWriter(file,{ownerUid:process.getuid(),ensureParents:()=>{}});
  const review=generateKeyPairSync('ed25519');
  const server=http.createServer(createRegistrarHandler((envelope,stage)=>registerReviewedCases({
    envelope,key:review.publicKey,stage,
  }),null,{audit}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/v1/register',{
      method:'POST',body:JSON.stringify({input:'private-audit-sentinel'})});
    expect(response.status).toBe(409);
    const content=fs.readFileSync(file,'utf8');
    expect(JSON.parse(content)).toEqual({time:expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      event_id:expect.stringMatching(/^[a-f0-9-]{36}$/),stage:'REVIEW_ENVELOPE',outcome:'REJECTED'});
    expect(content).not.toContain('private-audit-sentinel');
    expect(fs.statSync(file).mode&0o777).toBe(0o600);
  } finally {await new Promise(resolve=>server.close(resolve));}
});

it('无效 JSON 与不可用分别记录固定结果，审计异常不改变外部响应',async()=>{
  const records=[];
  const stderr=vi.spyOn(process.stderr,'write').mockImplementation(()=>true);
  const server=http.createServer(createRegistrarHandler(async (_input,stage)=>{
    stage('REPLAY');
    throw Error('qa_registrar_replay_unavailable');
  },null,{audit:record=>{records.push(record);throw Error('audit-secret');}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const url='http://127.0.0.1:'+server.address().port+'/v1/register';
    const malformed=await fetch(url,{method:'POST',body:'{sensitive'});
    expect(malformed.status).toBe(409);
    const unavailable=await fetch(url,{method:'POST',body:'{}'});
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({error:'qa_registrar_unavailable'});
    expect(records).toEqual([{stage:'REQUEST_PARSE',outcome:'REJECTED'},
      {stage:'REPLAY',outcome:'UNAVAILABLE'}]);
    expect(stderr.mock.calls.flat().join('')).not.toContain('audit-secret');
  } finally {stderr.mockRestore();await new Promise(resolve=>server.close(resolve));}
});

it('审计文件仅含枚举，拒绝链接及宽松权限，并限制文件大小',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qa-registrar-audit-'));
  directories.push(dir);
  const file=path.join(dir,'events');
  const audit=createAuditWriter(file,{ownerUid:process.getuid(),ensureParents:()=>{}});
  audit({stage:'REPLAY',outcome:'REJECTED',secret:'do-not-log',time:'forged',event_id:'forged'});
  expect(fs.statSync(file).mode&0o777).toBe(0o600);
  const first=JSON.parse(fs.readFileSync(file,'utf8'));
  expect(first).toEqual({time:expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    event_id:expect.stringMatching(/^[a-f0-9-]{36}$/),stage:'REPLAY',outcome:'REJECTED'});
  fs.writeFileSync(file,Buffer.alloc(1048576,65));
  audit({stage:'SAVE',outcome:'UNAVAILABLE'});
  const second=JSON.parse(fs.readFileSync(file,'utf8'));
  expect(second).toEqual({time:expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    event_id:expect.stringMatching(/^[a-f0-9-]{36}$/),stage:'SAVE',outcome:'UNAVAILABLE'});
  expect(second.event_id).not.toBe(first.event_id);
  expect(fs.statSync(file+'.1').size).toBe(1048576);
  fs.unlinkSync(file+'.1');
  fs.symlinkSync(path.join(dir,'target'),file+'.1');
  fs.writeFileSync(file,Buffer.alloc(1048576,65));
  expect(()=>audit({stage:'SAVE',outcome:'UNAVAILABLE'})).toThrow();
  expect(fs.lstatSync(file+'.1').isSymbolicLink()).toBe(true);
  fs.chmodSync(file,0o644);
  expect(()=>audit({stage:'SAVE',outcome:'REJECTED'})).toThrow();
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(dir,'target'),file);
  expect(()=>audit({stage:'SAVE',outcome:'REJECTED'})).toThrow();
  fs.unlinkSync(file);
  fs.writeFileSync(file,'',{mode:0o600});
  fs.linkSync(file,path.join(dir,'hardlink'));
  expect(()=>audit({stage:'SAVE',outcome:'REJECTED'})).toThrow();
  expect(()=>audit({stage:'sensitive-marker',outcome:'REJECTED'})).toThrow();
});
