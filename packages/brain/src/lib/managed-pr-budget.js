import {resolveGitHubToken} from '../github-credentials.js';

/** Never release a transaction connection while a queued or active query can still use it. */
export function createManagedPrBudget(client,{deadline,network={}}) {
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(Error('managed_pr_timeout')),Math.max(0,deadline-Date.now())),pending=new Set();
 let tail=Promise.resolve(),inTransaction=false;
 const remaining=()=>{controller.signal.throwIfAborted();const ms=deadline-Date.now();if(ms<=0){controller.abort(Error('managed_pr_timeout'));throw controller.signal.reason;}return ms;};
 const queue=(force,...args)=>{const promise=tail.then(()=>{if(!force)remaining();return client.query(...args);});tail=promise.catch(()=>{});
  pending.add(promise);promise.finally(()=>pending.delete(promise)).catch(()=>{});return promise;};
 const raw=(...args)=>queue(false,...args),cleanup=(...args)=>queue(true,...args);
 const db={abortSignal:controller.signal,release(){},async query(sql,...args){
  const command=String(sql).trim().toUpperCase();
  if(command==='ROLLBACK'){inTransaction=false;return cleanup(sql,...args);}
  remaining();if(inTransaction&&command!=='COMMIT')await raw("SELECT set_config('statement_timeout',$1,true)",[String(remaining())]);
  remaining();const result=await raw(sql,...args);if(command==='BEGIN')inTransaction=true;if(command==='COMMIT')inTransaction=false;return result;
 }};
 const tokenFn=async()=>{remaining();const token=await (network.tokenFn?network.tokenFn(controller.signal):resolveGitHubToken({signal:controller.signal}));remaining();return token;};
 const fetchFn=(url,request={})=>{remaining();const signal=request.signal?AbortSignal.any([request.signal,controller.signal]):controller.signal;
  const target=new URL(typeof url==='string'?url:url.href??url.url);
  return (target.hostname==='api.github.com'?(network.fetchFn??globalThis.fetch):globalThis.fetch)(url,{...request,signal});};
 return {db,fetchFn,githubOptions:{tokenFn,fetchFn},signal:controller.signal,cleanup,
  abort:error=>controller.abort(error),settle:()=>Promise.allSettled([...pending]),
  close:()=>{clearTimeout(timer);controller.abort();}};
}
