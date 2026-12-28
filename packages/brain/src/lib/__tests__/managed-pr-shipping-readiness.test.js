import {it,expect} from 'vitest';
import {readManagedPrCi} from '../managed-pr-shipping-readiness.js';
const repo='perfectuser21/cecelia',head='a'.repeat(40);
function deps(change=()=>{}) {
 const protection={strict:true,contexts:['源码保底通过'],checks:[{context:'源码保底通过',app_id:42}]};
 const runs={total_count:1,check_runs:[{name:'源码保底通过',head_sha:head,status:'completed',conclusion:'success',app:{id:42}}]};
 const status={sha:head,total_count:0,statuses:[]};change({protection,runs,status});
 return {tokenFn:async()=> 'fixture-token',fetchFn:async url=>({ok:true,json:async()=>url.pathname.endsWith('/required_status_checks')?protection:url.pathname.endsWith('/check-runs')?runs:status})};
}
it('读取实际必需的严格保护和精确 HEAD 上的成功检查',async()=>{
 expect(await readManagedPrCi({repo,head},deps())).toEqual({strict:true,required_checks:['源码保底通过']});
});
it.each(['not_strict','failure','head','app','truncated','no_context'])('检查 %s 不可信时失败关闭',async kind=>{
 const options=deps(({protection,runs})=>{if(kind==='not_strict')protection.strict=false;
  if(kind==='failure')runs.check_runs[0].conclusion='failure';if(kind==='head')runs.check_runs[0].head_sha='b'.repeat(40);
  if(kind==='app')runs.check_runs[0].app.id=43;if(kind==='truncated')runs.total_count=101;if(kind==='no_context')protection.contexts=[];});
 await expect(readManagedPrCi({repo,head},options)).rejects.toThrow();
});
