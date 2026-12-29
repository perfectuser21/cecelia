import { isDeepStrictEqual } from 'node:util';
import { f1WriteSetContains } from '../workflow-foundation/director-f1-domains.js';
const sha=/^[a-f0-9]{40}$/;
const fail=()=>{throw Object.assign(Error('MANAGED_PR_RESUME_REMOTE_UNCONFIRMED'),{code:'MANAGED_PR_RESUME_REMOTE_UNCONFIRMED'});};
async function pages(read,prefix,limit) {
 const all=[];
 for(let page=1;page<=limit;page++) {
  const r=await read(`${prefix}${prefix.endsWith('?') ? '' : '&'}per_page=100&page=${page}`);
  if(!Array.isArray(r?.data)||typeof r.next!=='boolean'||r.data.length>100||(r.next&&r.data.length!==100))fail();
  all.push(...r.data);if(!r.next)return all;
 }
 fail();
}
async function validateTrees(repo,head,files,read) {
 const cache=new Map();
 async function tree(id) {
  if(!cache.has(id)) {
   const data=(await read(`repos/${repo}/git/trees/${id}`))?.data;
   if(data?.truncated!==false||!Array.isArray(data.tree))fail();
   cache.set(id,data.tree);
  }
  return cache.get(id);
 }
 for(const file of files) {
  let id=head;const parts=file.path.split('/');
  for(let i=0;i<parts.length;i++) {
   const entries=(await tree(id)).filter(entry=>entry.path===parts[i]);
   if(entries.length!==1||!sha.test(entries[0].sha??''))fail();
   const entry=entries[0];
   if(i===parts.length-1) {if(entry.type!=='blob'||!['100644','100755'].includes(entry.mode))fail();}
   else {if(entry.type!=='tree'||entry.mode!=='040000')fail();id=entry.sha;}
  }
 }
}
async function openPull({repo,branch},read) {
 const owner=repo.split('/')[0];
 const [refResult,mainResult,pulls]=await Promise.all([
  read(`repos/${repo}/git/ref/heads/${branch}`),read(`repos/${repo}/branches/main`),
  pages(read,`repos/${repo}/pulls?state=all&head=${owner}:${branch}`,10)]);
 const ref=refResult?.data,main=mainResult?.data?.commit?.sha;
 if(pulls.length!==1||!sha.test(main??'')||!sha.test(ref?.object?.sha??''))fail();
 const candidate=pulls[0],head=ref.object.sha;
 if(!Number.isSafeInteger(candidate?.number)||candidate.number<1)fail();
 const pr=(await read(`repos/${repo}/pulls/${candidate.number}`))?.data;
 if(pr?.number!==candidate.number)fail();
 if(!Number.isSafeInteger(pr?.number)||pr.number<1||pr.state!=='open'||pr.draft!==false
  ||pr.html_url!==`https://github.com/${repo}/pull/${pr.number}`||pr.head?.ref!==branch||pr.head?.sha!==head
  ||pr.head?.repo?.full_name!==repo||pr.base?.ref!=='main'||typeof pr.base?.sha!=='string'||!sha.test(pr.base.sha)||pr.base?.repo?.full_name!==repo
  ||!Number.isSafeInteger(pr.changed_files)||pr.changed_files<1||pr.changed_files>=3000)fail();
 return {head,main,pr};
}
async function snapshot({repo,branch,base,scope},read) {
 const {head,main,pr}=await openPull({repo,branch},read);
 const [headAncestor,mainAncestor,comparison,fileRows,prBaseAncestor]=await Promise.all([
  read(`repos/${repo}/compare/${base}...${head}`),read(`repos/${repo}/compare/${base}...${main}`),
  read(`repos/${repo}/compare/${main}...${head}`),pages(read,`repos/${repo}/pulls/${pr.number}/files?`,30),
  pr.base.sha===main?null:read(`repos/${repo}/compare/${pr.base.sha}...${main}`)]);
 if(pr.base.sha!==main){const c=prBaseAncestor?.data;if(c?.base_commit?.sha!==pr.base.sha||c?.merge_base_commit?.sha!==pr.base.sha||c.status!=='ahead')fail();}
 for(const result of [headAncestor,mainAncestor]) {
  const c=result?.data;if(c?.base_commit?.sha!==base||c?.merge_base_commit?.sha!==base||!['ahead','identical'].includes(c.status))fail();
 }
 const compare=comparison?.data;
 if(compare?.base_commit?.sha!==main||!sha.test(compare?.merge_base_commit?.sha??'')||!['ahead','identical','behind','diverged'].includes(compare.status))fail();
 const files=fileRows.map(file=>({path:file?.filename,status:file?.status}));
 if(files.length!==pr.changed_files||new Set(files.map(file=>file.path)).size!==files.length
  ||!files.every(file=>['added','modified'].includes(file.status)&&typeof file.path==='string'&&Buffer.byteLength(file.path)<=1024
   &&!/[\\:\p{Cc}]/u.test(file.path)&&file.path.split('/').every(part=>part&&part!=='.'&&part!=='..'&&part!=='.git'&&!part.startsWith('-')))
  ||!f1WriteSetContains(scope,files.map(file=>file.path)))fail();
 await validateTrees(repo,head,files,read);
 files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 return {repo,branch,base,number:pr.number,url:pr.html_url,head,main,merge_base:compare.merge_base_commit.sha,files,pr_base_sha:pr.base.sha};
}
export async function verifyManagedPrResumeGithub(input,read,{includePrBase=false}={}) {
 if(!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input?.repo??'')
  ||!/^cp-[A-Za-z0-9._-]{1,120}$/.test(input?.branch??'')||!sha.test(input?.base??'')||typeof read!=='function'||!input.scope||typeof input.scope!=='object')fail();
 const first=await snapshot(input,read),second=await snapshot(input,read);if(!isDeepStrictEqual(first,second))fail();
 const {pr_base_sha,...result}=first;return includePrBase?{...result,pr_base_sha}:result;
}
async function githubReader(options) {
 if((process.env.NODE_ENV==='test'||process.env.VITEST||process.env.NODE_TEST_CONTEXT)&&(!options.tokenFn||!options.fetchFn))fail();
 const {tokenFn,fetchFn=globalThis.fetch}=options;
 const resolveToken=tokenFn??(await import('../github-credentials.js')).resolveGitHubToken;
 const token=await resolveToken();if(!token)fail();
 return async endpoint=>{
  const target=new URL(`https://api.github.com/${endpoint}`);
  const response=await fetchFn(target,{method:'GET',redirect:'error',signal:AbortSignal.timeout(10000),headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`}});
  if(!response.ok)fail();const link=response.headers?.get('link');let next=false;
  if(link) {
   const matches=[...link.matchAll(/<([^>]+)>;\s*rel="([^"]+)"/g)];if(!matches.length)fail();
   const entry=matches.find(match=>match[2]==='next');
   if(entry) {const nextUrl=new URL(entry[1]),expected=new URL(target);expected.searchParams.set('page',String(Number(target.searchParams.get('page'))+1));if(nextUrl.href!==expected.href)fail();next=true;}
  }
  return {data:await response.json(),next};
 };
}
export async function readManagedPrResumeGithub(input,options={}) {
 return verifyManagedPrResumeGithub(input,await githubReader(options),{includePrBase:options.includePrBase===true});
}

// 串行原运行只能读取 PR 身份。此结果不含文件、恢复清单或写入许可。
export async function observeSerialPull({repo,branch,base},options={}) {
 if(repo!=='perfectuser21/cecelia'||!/^cp-[A-Za-z0-9._-]{1,120}$/.test(branch)||!sha.test(base))fail();
 const read=await githubReader(options);
 const observe=async()=>{
  const {head,main,pr}=await openPull({repo,branch},read);
  if(main!==base||pr.base.sha!==base||head===base)fail();
  return {number:pr.number,url:pr.html_url,head};
 };
 const first=await observe();
 const {data}=await read(`repos/${repo}/compare/${base}...${first.head}`);
 if(data?.base_commit?.sha!==base||data.merge_base_commit?.sha!==base||data.status!=='ahead'
   ||!isDeepStrictEqual(first,await observe()))fail();
 return first;
}
