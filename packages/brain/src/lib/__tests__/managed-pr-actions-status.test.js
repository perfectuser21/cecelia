import { it, expect } from 'vitest';
import { readManagedPrCi } from '../managed-pr-shipping-readiness.js';
const repo='perfectuser21/cecelia',head='a'.repeat(40),base='b'.repeat(40),main='c'.repeat(40),pr=42,branch='cp-test',run=12345;
function fixture() {
 const protectedStatus={id:12,context:'P-Stack original task',state:'success',target_url:`https://github.com/${repo}/actions/runs/${run}`};
 const source={...protectedStatus,creator:{id:41898282,login:'github-actions[bot]',type:'Bot'}};
 const value={
  protection:{strict:true,contexts:['P-Stack original task'],checks:[{context:'P-Stack original task',app_id:15368}]},
  checks:{total_count:0,check_runs:[]},status:{sha:head,total_count:1,statuses:[protectedStatus]},statuses:[source],
  pull:{number:pr,state:'open',mergeable:true,mergeable_state:'clean',head:{sha:head,ref:branch,repo:{full_name:repo}},base:{sha:base,ref:'main',repo:{full_name:repo}}},
  run:{id:run,status:'completed',conclusion:'success',run_attempt:1,event:'workflow_run',head_branch:'main',head_sha:main,path:'.github/workflows/pstack-original-task.yml',repository:{full_name:repo},head_repository:{full_name:repo},check_suite_id:99},
  suite:{id:99,status:'completed',conclusion:'success',head_sha:main,app:{id:15368,slug:'github-actions'},repository:{full_name:repo}},
  compare:{status:'ahead',merge_base_commit:{sha:main}},
  artifacts:{total_count:2,artifacts:[{id:24,expired:false,name:`pstack-verification-v1-pr-${pr}-head-${head}-base-${base}-attempt-1`,workflow_run:{id:run}},{id:25,expired:false,name:`pstack-proof-v1-pr-${pr}-head-${head}-base-${base}-status-12-attempt-1`,workflow_run:{id:run}}]},
 };
 const map={'branches/main/protection/required_status_checks':'protection',[`commits/${head}/check-runs`]:'checks',[`commits/${head}/status`]:'status',[`commits/${head}/statuses`]:'statuses',[`pulls/${pr}`]:'pull',[`actions/runs/${run}`]:'run','check-suites/99':'suite',[`compare/${main}...${base}`]:'compare',[`actions/runs/${run}/artifacts`]:'artifacts'};
 return {value,options:{tokenFn:async()=> 'fixture',fetchFn:async url=>{const u=new URL(url);expect(u.origin).toBe('https://api.github.com');const key=map[u.pathname.slice(`/repos/${repo}/`.length)];if(!key)throw Error('unexpected_network');return {ok:true,json:async()=>value[key]};}}};
}
const input={repo,head,pr_number:pr,branch,pr_base_sha:base,main_sha:base};
it('官方 Actions 状态及该运行绑定的 PR、HEAD 和基线回执均真实时通过',async()=>{
 const f=fixture();expect(await readManagedPrCi(input,f.options)).toEqual({strict:true,required_checks:['P-Stack original task']});
});
it.each(['wrong_app','failure','creator','wrong_run','other_workflow','suite','wrong_pr','wrong_head','wrong_base','not_clean','missing_artifact','missing_verification','expired','wrong_attempt','duplicate','older','untrusted_context','wrong_main','partial_page'])('拒绝不可信状态 %s',async kind=>{
 const f=fixture(),v=f.value;
 if(kind==='wrong_app')v.protection.checks[0].app_id=42;
 if(kind==='failure')v.status.statuses[0].state='failure';
 if(kind==='creator')v.statuses[0].creator.id=1;
 if(kind==='wrong_run')v.status.statuses[0].target_url=`https://github.com/${repo}/actions/runs/9`;
 if(kind==='other_workflow')v.run.path='.github/workflows/other.yml';
 if(kind==='suite')v.suite.app.id=1;
 if(kind==='wrong_pr')v.pull.number=43;
 if(kind==='wrong_head')v.pull.head.sha='d'.repeat(40);
 if(kind==='wrong_base')v.pull.base.sha='d'.repeat(40);
 if(kind==='not_clean')v.pull.mergeable_state='blocked';
 if(kind==='missing_artifact')v.artifacts={total_count:0,artifacts:[]};
 if(kind==='missing_verification')v.artifacts={total_count:1,artifacts:[v.artifacts.artifacts[1]]};
 if(kind==='expired')v.artifacts.artifacts[0].expired=true;
 if(kind==='wrong_attempt')v.run.run_attempt=2;
 if(kind==='duplicate')v.artifacts.artifacts.push({...v.artifacts.artifacts[0]});
 if(kind==='older')v.statuses.unshift({...v.statuses[0],id:13,state:'failure'});
 if(kind==='untrusted_context'){v.protection.contexts=['other'];v.protection.checks[0].context='other';v.status.statuses[0].context='other';v.statuses[0].context='other';}
 if(kind==='wrong_main')v.compare.status='diverged';
 if(kind==='partial_page')v.statuses=Array.from({length:100},(_,i)=>({...v.statuses[0],id:i+100}));
 await expect(readManagedPrCi(input,f.options)).rejects.toThrow();
});

it('同名 check-run 成功不能掩盖 P-Stack 状态失败',async()=>{
 const f=fixture();f.value.status.statuses[0].state='failure';
 f.value.checks={total_count:1,check_runs:[{name:'P-Stack original task',head_sha:head,status:'completed',conclusion:'success',app:{id:15368}}]};
 await expect(readManagedPrCi(input,f.options)).rejects.toThrow();
});

it('同名 Actions check-run 不能替代受保护状态回执',async()=>{
 const f=fixture();f.value.status={sha:head,total_count:0,statuses:[]};
 f.value.checks={total_count:1,check_runs:[{name:'P-Stack original task',head_sha:head,status:'completed',conclusion:'success',app:{id:15368}}]};
 await expect(readManagedPrCi(input,f.options)).rejects.toThrow();
});
it.each([null,-1])('特殊状态必须绑定官方 Actions 应用 %s',async app=>{
 const f=fixture();f.value.protection.checks[0].app_id=app;
 await expect(readManagedPrCi(input,f.options)).rejects.toThrow();
});
it('伪造的新状态不能重放旧运行回执',async()=>{
 const f=fixture();f.value.status.statuses[0].id=13;f.value.statuses[0].id=13;
 await expect(readManagedPrCi(input,f.options)).rejects.toThrow();
});
it('同名失败 check-run 不能被有效状态掩盖',async()=>{
 const f=fixture();f.value.checks={total_count:1,check_runs:[{name:'P-Stack original task',head_sha:head,status:'completed',conclusion:'failure',app:{id:15368}}]};
 await expect(readManagedPrCi(input,f.options)).rejects.toThrow();
});
