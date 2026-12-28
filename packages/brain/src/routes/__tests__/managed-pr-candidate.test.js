import express from 'express';
import request from 'supertest';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
beforeEach(()=>vi.stubGlobal('fetch',async()=>{throw Error('test network prohibited');}));
afterEach(()=>vi.unstubAllGlobals());
import { registerTaskReadRoutes } from '../task-read-routes.js';
it('候选只接受任务号与运行号', async () => {
 const app=express(), router=express.Router();
 registerTaskReadRoutes(router, {}, { managedPrCandidateOptions:{ readProof:async()=>({verdict:'pass'}) } });
 app.use('/tasks',router);
 const id='11111111-1111-4111-8111-111111111111',run='22222222-2222-4222-8222-222222222222';
 expect((await request(app).get(`/tasks/${id}/managed-pr-candidate`).query({run_id:run})).status).toBe(200);
 expect((await request(app).get(`/tasks/${id}/managed-pr-candidate`).query({run_id:run,head:'fake'})).status).toBe(400);
});

it.each(['v2','v3'])('真实候选路由 %s 绑定续接身份与当前主干，并拒绝 HEAD 和写域漂移', async version => {
 const { codingStageReceipt }=await import('./helpers/coding-pathway-receipt.js');
 const id='11111111-1111-4111-8111-111111111111',run='22222222-2222-4222-8222-222222222222';
 const repo='perfectuser21/cecelia',head='a'.repeat(40),main='b'.repeat(40),epoch='2026-12-28 00:00:00.123456+00';
 const scope={status:'frozen',resolver:'director-cecelia-f1-v1',domain_version:1,exact_paths:['src/example.js'],path_prefixes:[]};
 const receipt=codingStageReceipt(id); receipt.coding_pathway_selection.source_revision='2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
 receipt.coding_pathway_stage_verification.source_revision=receipt.coding_pathway_selection.source_revision;
 receipt.ship_candidate.current_run_id=run;
 const task={id,status:'in_progress',claimed_by:'headed:developer',task_type:'codex_dev',executor_kind:'external-worker',description:null,project_id:null,
  payload:{current_run_id:run,branch:'cp-test',director_coding_scope:scope},result:receipt};
 const row={id,claimed_by:task.claimed_by,claim_epoch:epoch,epoch_matches:true,payload:task.payload,result:task.result};
 const reservation={schema_version:`managed-workspace-resume/${version}`,repo,branch:'cp-test',base_sha:'c'.repeat(40),scope,
  claimed_by:task.claimed_by,claim_epoch:epoch,pr:{number:41,head:'d'.repeat(40),url:`https://github.com/${repo}/pull/41`}};
 let remote={repo,branch:'cp-test',number:41,url:reservation.pr.url,head,main};let paths=['src/example.js'],remoteReads=0;
 const pool={query:async sql=>sql.includes('claimed_at::text')?{rows:[structuredClone(row)]}
  :{rows:[{...structuredClone(task),...(sql.includes('canonical_f1_required')?{canonical_f1_required:false,canonical_f1_route_valid:true}:{})}]}};
 const options={readReservation:async()=>structuredClone(reservation),readRemote:async()=>{remoteReads++;return structuredClone(remote);},gateOptions:{
  transaction:async(_p,_id,fn)=>fn(pool),verifyPull:async()=>true,verifyScopedAuthority:async()=>true,
  readScopeReceipt:async()=>({evidence:{director_coding_scope:scope}}),
  readCandidateImpact:async()=>({required:false,provenance:{kind:'github_pr_files',repo,pr:41,head_revision:head,base_revision:main,changed_files:paths}})}};
 const app=express(),router=express.Router();registerTaskReadRoutes(router,pool,{managedPrCandidateOptions:options});app.use('/tasks',router);
 const read=()=>request(app).get(`/tasks/${id}/managed-pr-candidate`).query({run_id:run});
 const first=await read();expect(first.status,JSON.stringify(first.body)).toBe(200);expect(first.body.main_sha).toBe(main);expect(remoteReads).toBe(2);
 remote={...remote,head:'d'.repeat(40)};expect((await read()).status).toBe(409);remote.head=head;
 remote.number=42;expect((await read()).status).toBe(409);remote.number=41;
 reservation.claim_epoch='2026-12-28T00:00:00.123456Z';expect((await read()).status).toBe(200);
 row.epoch_matches=false;expect((await read()).status).toBe(409);row.epoch_matches=true;reservation.claim_epoch=epoch;
 row.payload={...task.payload,current_run_id:'33333333-3333-4333-8333-333333333333'};expect((await read()).status).toBe(409);row.payload=task.payload;
 row.result={...receipt,ship_candidate:{...receipt.ship_candidate,current_run_id:'33333333-3333-4333-8333-333333333333'}};expect((await read()).status).toBe(409);row.result=receipt;
 paths=['outside/file'];expect((await read()).status).toBe(409);
});
