import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { directory } from '../../execution-directory/directory.js';
import { createRegisteredCodingQaJob } from '../../lib/registered-coding-qa.js';
import { createCodingMergeGateRouter } from '../../routes/coding-merge-gate.js';
import { codingStageReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createRoutedTask } from '../../work-routing-store.js';
import { seedActiveF1 } from '../fixtures/work-routing-fixture.js';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';

export function registerWorkspaceAuthorScenarios(getPool) {
  it.each([['zenithjoy-workspace',false],['cecelia',false],['zenithjoy-workspace',true]])(
    '%s 有头候选从合并门 78 到受控作者派发，原分支不符时不建子单（升级旧回执 %s）', async (slug,legacy) => {
    const pool=getPool();
    const {createFleetWorkerServer} = createRequire(import.meta.url)('../../../scripts/fleet-worker/fleet-worker.cjs');
    const repo='perfectuser21/'+slug, pr=41, head='9'.repeat(40), base='d'.repeat(40);
    const source=randomUUID(), branch='cp-workspace-'+source, url=`https://github.com/${repo}/pull/${pr}`;
    await pool.query("INSERT INTO map_scope_repositories(scope_key,repo,adapter_key) VALUES('workspace','zenithjoy-workspace','legacy-ledger-v1') ON CONFLICT DO NOTHING");
    await seedActiveF1(pool,'workspace','F1');
    const {task_id:id}=await createRoutedTask(pool,{source:'api',source_id:source,title:slug+' 补件 '+source,
      mutation_intent:'write',declared_change_kind:'new_capability',repo_hint:repo,map_scope_hint:['F1'],
      branch,base_sha:'a'.repeat(40),metadata:{headed_manual:'true',mode:'headed'},task:{executor_kind:'headed-session'}},
    [{repo:slug,aliases:[repo]}]);
    const result=codingStageReceipt(id);
    Object.assign(result.ship_candidate,{repo,pr_url:url,head_sha:head});
    Object.assign(result.coding_pathway_stage_verification,{pr_url:url,head_sha:head});
    for(const proof of [result.coding_pathway_selection,result.coding_pathway_stage_verification]){
      proof.source_revision='2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
    }
    await pool.query("UPDATE tasks SET status='in_progress',claimed_by=$2,result=$3 WHERE id=$1",[id,result.ship_candidate.actor,result]);
    const token=randomUUID(), machine='us-mac-m4', runs=new Map();
    const potetoQaRunner={
      start:vi.fn(async pin=>{runs.set(pin.run_id,pin);return {status:'accepted'};}),
      inspect:vi.fn(async pin=>!runs.has(pin.run_id)?{status:'not_found'}:
        pin.phase==='case-author'?{status:'running'}:{status:'exited',exit_code:78,signal:null}),
    };
    const server=createFleetWorkerServer({machineId:machine,attemptToken:token,potetoQaRunner});
    const client=await pool.connect();
    try {
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      const grant={id:'qa-grant',state:'active',surface:'harness',provider:'codex',account_id:'team6',
        profile_id:slug==='cecelia'?'managed-coding':'managed-coding-qa',repo_scope:[repo]};
      const node={id:'worker-version',canonical_id:machine,state:'active',machine_status:'active',grants:[grant],
        endpoints:{worker:'http://127.0.0.1:'+server.address().port}};
      const db={connect:async()=>({query:db.query,release:()=>{}}),query:async(sql,args)=>{
        if(sql.includes('FROM execution_nodes'))return {rows:[node]};
        if(sql.includes('FROM execution_grants'))return {rows:args[4]===grant.profile_id && args[5]===repo?[grant]:[]};
        return client.query(sql,args);
      }};
      const pull={changed_files:1,number:pr,html_url:url,state:'open',draft:false,merged:false,head:{sha:head,ref:branch,repo:{full_name:repo}},
        base:{sha:base,ref:'main',repo:{full_name:repo,default_branch:'main'}}};
      const fetchLocal=globalThis.fetch;
      vi.stubEnv('GITHUB_TOKEN',token);
      vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);
      vi.stubEnv('KERNEL_FLEET_BRIDGE_TOKEN',token);
      vi.stubGlobal('fetch',async(target,options)=>{
        if(String(target).startsWith(node.endpoints.worker+'/'))return fetchLocal(target,options);
        if(String(target).endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{type:'commit',sha:base}});
        if(String(target).endsWith('/pulls/'+pr+'/files?per_page=100&page=1'))
          return Response.json([{status:'modified',filename:'README.md'}]);
        if(String(target).endsWith('/pulls/'+pr))return Response.json(pull);
        throw Error('未预期的外部请求');
      });
      await directory.withSnapshot({version:'fixture',nodes:[node],expiresAt:Date.now()+30000},async()=>{
        const app=express().use(createCodingMergeGateRouter({pool:db}));
        const params={repo,pr,head,base,task_id:id}, auth='Bearer '+token;
        const job=createRegisteredCodingQaJob({isolated:()=>false});
        const children=async()=> (await db.query('SELECT * FROM tasks WHERE parent_task_id=$1',[id])).rows;
        let runId;
        if(legacy){
          const old={code:'CODING_MERGE_INDEPENDENT_CASE_MISSING',pr,head,base,development_run_id:null,
            run_id:author.qaRunId([id,null,result.ship_candidate.actor,repo,pr,base,head]),exit_code:78,retry:null};
          await db.query("UPDATE tasks SET result=jsonb_set(result,'{coding_pathway_qa_failure}',$2::jsonb) WHERE id=$1",[id,old]);
          const failure=async()=> (await db.query('SELECT result FROM tasks WHERE id=$1',[id])).rows[0].result.coding_pathway_qa_failure;
          pull.head.ref='cp-unrelated'; await job(db);
          expect(potetoQaRunner.inspect).not.toHaveBeenCalled();
          expect(await children()).toHaveLength(0);
          pull.head.ref=branch; await job(db);
          expect(await failure()).toEqual(old);
          expect(await children()).toHaveLength(0);
          expect(potetoQaRunner.start).toHaveBeenCalledTimes(1);
          runId=potetoQaRunner.start.mock.calls[0][0].run_id;
          expect(runId).not.toBe(old.run_id);
          await job(db);
          expect(await children()).toHaveLength(0);
          expect(await failure()).toEqual({...old,repo,run_id:runId,criteria_sha256:author.criteriaDigest(result.coding_pathway_selection.acceptance)});
        } else {
          const started=await request(app).post('/candidate/independent/start').query(params).set('Authorization',auth).expect(202);
          const inspected=await request(app).get('/candidate/independent/inspect').query(params).set('Authorization',auth).expect(200);
          expect(inspected.body).toMatchObject({exit_code:78,run_id:started.body.run_id});
          runId=started.body.run_id;
        }
        const task=(await db.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
        if(slug==='cecelia'){
          expect(potetoQaRunner.start.mock.calls[0][0].authority_digest).toBe('9'.repeat(64));
          expect(task.result.coding_pathway_qa_failure.authority_digest).toBe('9'.repeat(64));
        }
        const binding=author.authorBinding(task);
        expect(binding).toMatchObject({repo,head,base,pr,failed_qa_run_id:runId,development_run_id:null,
          criteria_sha256:author.criteriaDigest(result.coding_pathway_selection.acceptance)});
        pull.head.ref='cp-unrelated';
        await job(db);
        expect(await children()).toHaveLength(0);
        expect(potetoQaRunner.start).toHaveBeenCalledTimes(1);
        pull.head.ref=branch;
        await job(db);
        await job(db);
        expect(await children()).toMatchObject([{id:binding.author_task_id,status:'in_progress',task_type:'codex_test_gen',
          claimed_by:author.OWNER,payload:{registered_qa_author:binding}}]);
        const receipt=await db.query('SELECT * FROM work_routing_receipts WHERE task_id=$1',[binding.author_task_id]);
        expect(receipt.rows).toMatchObject([{repo:slug,source:'child',pipeline:'code_review',
          evidence:{parent_task_id:id,parent_routing_receipt_id:task.payload.routing_receipt_id,repo,base,head}}]);
        const inspectedRuns=potetoQaRunner.inspect.mock.calls.map(([pin])=>pin).filter(pin=>!pin.phase && pin.task_id===id);
        expect(inspectedRuns).toHaveLength(legacy?4:3);
        for(const pin of inspectedRuns) expect(pin).toMatchObject({run_id:runId,
          criteria_sha256:binding.criteria_sha256,development_run_id:null,repo,pr,base,head});
        expect(potetoQaRunner.start).toHaveBeenCalledTimes(2);
        expect(potetoQaRunner.start.mock.calls[1][0]).toMatchObject({phase:'case-author',repo,pr,head,base,task_id:id,
          author_task_id:binding.author_task_id,failed_qa_run_id:runId,criteria_sha256:binding.criteria_sha256,
          run_id:author.authorRunId(task,binding,0)});
      });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await client.query("UPDATE tasks SET status='cancelled' WHERE id=$1 OR parent_task_id=$1",[id]);
      client.release();
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
  });
}
