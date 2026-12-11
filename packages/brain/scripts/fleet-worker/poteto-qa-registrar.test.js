import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { compileAssertion, readReviewedEnvelope } from './poteto-qa-registrar.mjs';
import { createRegistrarHandler } from './poteto-qa-registrar-service.mjs';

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
