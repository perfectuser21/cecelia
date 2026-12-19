import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';
import { createRoutedTask } from '../../work-routing-store.js';
import { recordCodingQaFailure } from '../../lib/coding-qa-failure.js';
import { advanceRegisteredQaAuthor } from '../../lib/registered-qa-author.js';

export function registerTerminalScenarios(getPool) {
  it.each([
    [88,'review',null],[90,'registrar',null],
    [83,'author','model_unavailable'],[86,'review','model_unavailable'],
    [84,'author','invalid_response'],[87,'review','invalid_response'],
    [85,'author','insufficient_proposals'],[92,'author','invalid_proposal'],
  ])('合并门仅报告当前补件的终态 %i',async(exit_code,stage,category)=>{
    const pool=getPool();
    const {default:express}=await import('express');
    const {default:request}=await import('supertest');
    const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
    const {codingStageReceipt}=await import('../../routes/__tests__/helpers/coding-pathway-receipt.js');
    const {investigationRevision}=await import('../../lib/coding-investigation-contract.js');
    const repo=author.CECELIA_REPO, source=randomUUID(), base='d'.repeat(40);
    const {task_id:id}=await createRoutedTask(pool,{
      source:'api',source_id:source,title:'补件拒绝 '+source,mutation_intent:'write',
      declared_change_kind:'new_capability',repo_hint:repo,map_scope_hint:['F1'],
      branch:'cp-rejection-'+source,base_sha:base,metadata:{headed_manual:'true',mode:'headed'},
      task:{executor_kind:'headed-session'},
    },[{repo:'cecelia',aliases:[repo]}]);
    const result=codingStageReceipt(id);
    const {pr_number:pr,pr_url:url,head_sha:head,actor}=result.ship_candidate;
    result.coding_pathway_selection.source_revision=investigationRevision;
    result.coding_pathway_stage_verification.source_revision=investigationRevision;
    const candidate={repo,pr,base,head,url}, failed_qa_run_id=randomUUID();
    const get=async()=>(await pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
    const token=randomUUID();
    vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);
    try {
      await pool.query("UPDATE tasks SET status='in_progress',claimed_by=$3,result=$2 WHERE id=$1",[id,result,actor]);
      await recordCodingQaFailure(pool,await get(),candidate,{status:'exited',exit_code:78,signal:null,repo,
        development_run_id:null,run_id:failed_qa_run_id,criteria_sha256:author.criteriaDigest(result.coding_pathway_selection.acceptance)});
      const task=await get(), binding=author.authorBinding(task);
      const dispatchQa=async({action})=>({run_id:failed_qa_run_id,status:action==='start'?'already_accepted':'running'});
      const app=express().use(createCodingMergeGateRouter({pool,dispatchQa,
        readCandidateImpact:async()=>({required:false,provenance:{base_revision:base}})}));
      const query={repo,pr,head,base,task_id:id,failed_qa_run_id};
      const read=async(extra={})=>(await request(app).get('/candidate/independent').query({...query,...extra})
        .set('Authorization','Bearer '+token).expect(409)).body;
      const blocked={verdict:'blocked',code:'CODING_MERGE_INDEPENDENT_UNVERIFIED',
        f1_required:true,candidate:expect.objectContaining({base,head,repo,pr})};
      const observed={...binding,schema_version:'fleet-coding-qa-inspect/v1',phase:'case-author',
        run_id:author.authorRunId(task,binding,0),status:'running'};
      let now=0;
      const advance=()=>advanceRegisteredQaAuthor({pool,task,candidate,dispatch:async()=>observed,now:()=>now});
      await advance();
      expect(await read()).toEqual(blocked);
      Object.assign(observed,{status:'exited',exit_code,signal:null,author_outcome:author.authorOutcome(exit_code,null,true)});
      if (category==='model_unavailable') {
        for (const attempt of [1,2]) {
          await advance();
          expect(await read()).toEqual(blocked);
          now+=60000;
          observed.run_id=author.authorRunId(task,binding,attempt);
        }
      }
      await advance();
      expect(await read({failed_qa_run_id:randomUUID()})).toEqual(blocked);
      await request(app).get('/candidate/independent').query({...query,base:'c'.repeat(40)})
        .set('Authorization','Bearer '+token).expect(400,{verdict:'blocked',code:'CODING_MERGE_IDENTITY_INVALID'});
      const accepted={...blocked,author_rejection:{stage,run_id:failed_qa_run_id,...(category && {category})}};
      expect(await read()).toEqual(accepted);
      const setActor=actor=>pool.query("UPDATE tasks SET result=jsonb_set(result,'{actor}',to_jsonb($2::text)) WHERE id=$1",
        [binding.author_task_id,actor]);
      // 真实路由和数据库回执接入轮询器。执行器状态落后时仍只接受本次已验证的拒绝。
      const gate=async()=>{
        const {checkPotetoMergeCandidate}=await import('../../../../../scripts/ci/poteto-merge-gate.mjs');
        const branch=task.payload.branch;
        const pull={number:pr,state:'open',draft:false,merged:false,html_url:url,
          base:{repo:{full_name:repo,default_branch:'main'},ref:'main',sha:base},head:{repo:{full_name:repo},ref:branch,sha:head}};
        const github=async address=>Response.json(String(address).endsWith('/git/ref/heads/main')
          ? {ref:'refs/heads/main',object:{type:'commit',sha:base}} : pull);
        const updates=[], reads=[];
        let elapsed=0;
        const fetchFn=async(raw,options)=>{
          const u=new URL(raw);
          if (u.hostname==='api.github.com') {
            if (options.method==='POST') {
              updates.push(JSON.parse(options.body));
              return new Response(null,{status:201});
            }
            return u.pathname.endsWith('/pulls') ? Response.json([pull]) : github(raw);
          }
          const path=u.pathname.slice('/api/brain/internal/coding-merge'.length)+u.search;
          if (u.searchParams.has('failed_qa_run_id')) reads.push(u.searchParams.get('failed_qa_run_id'));
          const response=await request(app)[options.method.toLowerCase()](path).set(options.headers);
          return Response.json(response.body,{status:response.status});
        };
        vi.stubEnv('GITHUB_TOKEN',randomUUID());
        vi.stubGlobal('fetch',github);
        try {
          await expect(checkPotetoMergeCandidate({repo,completedCi:{head,branch},independent:true,launchQa:true,
            githubToken:'fixture',brainToken:token,fetchFn,deadlineMs:61000,now:()=>elapsed,wait:async ms=>{elapsed+=ms;}}))
            .rejects.toThrow(/POTETO_MERGE_/);
        } finally {vi.unstubAllGlobals();}
        expect(updates.map(row=>row.state)).not.toContain('success');
        return {updates,reads,elapsed};
      };
      await setActor('wrong-owner');
      expect(await read()).toEqual(blocked);
      if (exit_code===88) {
        const pending=await gate();
        expect(pending.updates.at(-1).description).toBe('独立验收等待超出总预算');
      }
      await setActor(author.OWNER);
      expect(await read()).toEqual(accepted);
      if (exit_code===88 || exit_code===85) {
        const terminal=await gate();
        expect(terminal.updates.at(-1).description).toBe(exit_code===88?'独立验收用例复核被拒绝':'独立验收用例生成缺项');
        expect(terminal.reads).toEqual([failed_qa_run_id]);
        expect(terminal.elapsed).toBeLessThan(61000);
      }
      await pool.query("UPDATE tasks SET result=jsonb_set(result,'{evidence,worker_receipt,run_id}',to_jsonb($2::text)) WHERE id=$1",
        [binding.author_task_id,randomUUID()]);
      expect(await read()).toEqual(blocked);
    } finally {
      vi.unstubAllEnvs();
      await pool.query("UPDATE tasks SET status='cancelled' WHERE id=$1",[id]);
    }
  });
}
