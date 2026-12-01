import {createHmac,randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createRequire} from 'node:module';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const {createAttemptAbsenceProbe,createFleetWorkerServer}=createRequire(import.meta.url)('./fleet-worker.cjs');
const id='22222222-2222-4222-8222-222222222222';let dirs=[];
function fixture(runCommand=async()=>({stdout:''})) {const root=fs.mkdtempSync(path.join(os.tmpdir(),'absence-proof-'));dirs.push(root);const roots={state:'state',runtime:'runtime',worktrees:'worktrees',quarantine:'quarantine',credentials:'credentials'};for(const k of Object.keys(roots)){roots[k]=path.join(root,roots[k]);fs.mkdirSync(roots[k],{recursive:true});}return {roots,probe:createAttemptAbsenceProbe({roots,runCommand})};}
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});});
describe('attempt absence scanner',()=>{
 it('covers exact current and historical names and real protected paths',async()=>{const f=fixture();const result=await f.probe({attemptId:id});const by=Object.fromEntries(result.checks.map(x=>[x.kind,x]));
  expect(Object.keys(by).sort()).toEqual(['attempt_state','credential_consumption','legacy_runner_container','postgres_container','postgres_network','quarantine','runner_container','runtime_directory','workspace','workspace_admin','workspace_ownership'].sort());
  expect(by.workspace_admin.targets).toEqual([path.join(f.roots.worktrees,'.admin',`${id}.git`)]);expect(by.workspace_ownership.targets).toEqual([path.join(f.roots.worktrees,'.ownership',`${id}.json`)]);
  expect(by.legacy_runner_container.targets).toEqual(['cecelia-harness-22222222']);expect(by.postgres_container.targets).toEqual([`cecelia-pg-${id}`]);expect(result.discovered_targets).toEqual([]);
 });
 it('discovers quarantine variants and credential markers by embedded attempt identity',async()=>{const f=fixture();fs.writeFileSync(path.join(f.roots.quarantine,`${id}-1.json`),'{}');fs.writeFileSync(path.join(f.roots.credentials,'ref.json'),JSON.stringify({attempt_id:id}));const result=await f.probe({attemptId:id});const by=Object.fromEntries(result.checks.map(x=>[x.kind,x.status]));expect(by.quarantine).toBe('present');expect(by.credential_consumption).toBe('present');expect(result.discovered_targets.length).toBe(2);});
 it('treats matching label/prefix resources as present including legacy runner and network',async()=>{const f=fixture(async(_cmd,args)=>({stdout:args[0]==='container'?`a|cecelia-harness-22222222\nb|cecelia-pg-${id}`:`n|cecelia-attempt-${id}`}));const result=await f.probe({attemptId:id});const by=Object.fromEntries(result.checks.map(x=>[x.kind,x.status]));expect(by).toMatchObject({legacy_runner_container:'present',postgres_container:'present',postgres_network:'present'});expect(result.discovered_targets).toEqual(expect.arrayContaining(['a|cecelia-harness-22222222',`b|cecelia-pg-${id}`,`n|cecelia-attempt-${id}`]));});
 it('fails closed for labeled resources whose names do not contain the attempt id',async()=>{const f=fixture(async(_cmd,args)=>({stdout:args.includes(`label=cecelia.fleet.attempt_id=${id}`)?(args[0]==='container'?'x|renamed-runner':'y|renamed-network'):''}));const result=await f.probe({attemptId:id});expect(result.discovered_targets).toEqual(expect.arrayContaining(['x|renamed-runner','y|renamed-network']));});
 it('propagates filesystem and Docker inspection errors',async()=>{const f=fixture(async()=>{throw new Error('docker_denied');});await expect(f.probe({attemptId:id})).rejects.toThrow('docker_denied');fs.rmSync(f.roots.credentials,{recursive:true});fs.writeFileSync(f.roots.credentials,'blocked');const g=fixture();fs.rmSync(g.roots.credentials,{recursive:true});fs.writeFileSync(g.roots.credentials,'blocked');await expect(g.probe({attemptId:id})).rejects.toThrow();});
});

describe('attempt absence proof HTTP boundary',()=>{
 it('returns a nonce-bound signed proof for valid lease fields and rejects an invalid attempt UUID without probing',async()=>{
  const token='attempt-absence-proof-http-token-at-least-32-bytes',nonce=randomUUID();
  const lease=Object.freeze({lease_owner:'cleanup-reconciler',lease_generation:7});
  const attemptRunner=Object.fromEntries(['prepare','start','inspect','cancel','terminal','reconcile'].map(method=>[method,vi.fn(async()=>({}))]));
  const attemptAbsenceProbe=vi.fn(async()=>({checks:[{kind:'workspace',status:'absent',targets:[]}],discovered_targets:[]}));
  const server=createFleetWorkerServer({attemptToken:token,machineId:'us-mac-m4',attemptRunner,attemptAbsenceProbe,now:()=>0});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const call=attemptId=>fetch(`http://127.0.0.1:${server.address().port}/harness/attempts/${attemptId}/absence-proof`,{
   method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
   body:JSON.stringify({...lease,request_nonce:nonce}),
  });
  try{
   const response=await call(id);expect(response.status).toBe(200);
   const envelope=await response.json();
   expect(envelope.receipt).toMatchObject({contract_version:'attempt-cleanup-absence-proof/v1',status:'absent',attempt_id:id,
    actual_machine_id:'us-mac-m4',lease_owner:'cleanup-reconciler',lease_generation:7,request_nonce:nonce});
   expect(envelope.signature).toBe(createHmac('sha256',token).update(JSON.stringify(envelope.receipt)).digest('hex'));
   expect(attemptAbsenceProbe).toHaveBeenCalledOnce();
   expect(attemptAbsenceProbe).toHaveBeenCalledWith({attemptId:id,machineId:'us-mac-m4',leaseOwner:'cleanup-reconciler',leaseGeneration:7});
   const invalid=await call('22222222-2222-6222-8222-222222222222');expect(invalid.status).toBe(400);
   expect(attemptAbsenceProbe).toHaveBeenCalledOnce();
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
 });
});
