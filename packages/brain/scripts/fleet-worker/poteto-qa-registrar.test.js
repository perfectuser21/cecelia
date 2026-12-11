import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { compileAssertion, readReviewedEnvelope } from './poteto-qa-registrar.mjs';
import { createRegistrarHandler, persistReplayDiagnostic, registrarReplayResult } from './poteto-qa-registrar-service.mjs';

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


it('受保护登记只落有界执行枚举，125 走 503 且业务拒绝保持 409', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-replay-diagnostic-'));
  directories.push(root);
  const file = path.join(root, 'last-replay.json');
  const runId = randomUUID();
  const record = diagnostic => persistReplayDiagnostic(file, runId, diagnostic, { protect: () => {} });
  const safe = { revision:'base', criterion_index:0, reason:'fixture_module_missing' };
  const server = http.createServer(createRegistrarHandler(input =>
    registrarReplayResult(input.status, JSON.stringify(input.observation), record)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/v1/register';
    const send = (status, observation) => fetch(url, { method:'POST', body:JSON.stringify({ status, observation }) });
    const response = await send(75, safe);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error:'qa_registrar_unavailable' });
    const original = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(original)).toEqual({ author_run_id:runId, recorded_at:expect.any(String), ...safe });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(original).not.toContain('SECRET_BODY');
    for (const observation of [{ ...safe, stderr:'SECRET_BODY' }, { ...safe, reason:'SECRET_BODY' },
      { ...safe, criterion_index:99 }, { ...safe, reason:'x'.repeat(300) }]) {
      expect((await send(75, observation)).status).toBe(503);
    }
    expect((await send(65, safe)).status).toBe(409);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    const sandbox = { ...safe, reason:'sandbox_dependency_image_invalid' };
    expect((await send(75, sandbox)).status).toBe(503);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject(sandbox);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
