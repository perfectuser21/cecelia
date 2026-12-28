import {describe,it,expect} from 'vitest';
import {readCandidateF1Impact} from './candidate-impact.js';
import {F1_IDENTITY,F1_SOURCE_PATH} from './policy.js';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
const head='a'.repeat(40),base='b'.repeat(40),identity={repo:F1_IDENTITY.repo,pr:9,head};
const fresh={freshness:{status:'fresh'},affected_nodes:[],unclaimed_files:[]};
function setup(files,{second={},impact=fresh,count=files.length,status=200}={}){
 const requests=[],pull={number:9,state:'open',merged:false,base:{repo:{full_name:F1_IDENTITY.repo},ref:'main',sha:base},head:{sha:head},changed_files:count};let pulls=0;
 return {requests,options:{resolveToken:async()=>'fixture-not-a-secret',radius:async(input,{db})=>{requests.push({radius:input,db});return impact;},fetchFn:async(url,opts)=>{requests.push({url,opts});const value=url.includes('/files?')?files.slice((Number(new URL(url).searchParams.get('page'))-1)*100,Number(new URL(url).searchParams.get('page'))*100):{...pull,...(++pulls===2?second:{})};return {ok:status===200,json:async()=>value};}}};
}
describe('canonical candidate F1 impact',()=>{
 it('preserves other repositories without an F1 request',async()=>{expect((await readCandidateF1Impact({}, {...identity,repo:'perfectuser21/other'})).required).toBe(false);});
 it('detects protected paths and renames despite any original task scope',async()=>{const f=setup([{filename:'docs/moved.md',previous_filename:F1_SOURCE_PATH,status:'renamed'}]);expect((await readCandidateF1Impact({},identity,f.options)).required).toBe(true);expect(f.requests.filter(x=>x.url).every(x=>x.opts.redirect==='error')).toBe(true);});
 it('uses actual base and files for canonical mapper F1 result',async()=>{const f=setup([{filename:'packages/brain/src/real-business.js',status:'modified'}],{impact:{...fresh,affected_nodes:[{capability_id:F1_IDENTITY.capability_id}]}}),db={};expect((await readCandidateF1Impact(db,identity,f.options)).required).toBe(true);expect(f.requests.find(x=>x.radius)).toEqual({db,radius:{repo:'cecelia',base_revision:base,changed_files:['packages/brain/src/real-business.js']}});});
 it('preserves confirmed non-F1 mapper result',async()=>{const f=setup([{filename:'docs/readme.md',status:'modified'}]);expect((await readCandidateF1Impact({},identity,f.options)).required).toBe(false);});
 it.each(['ancestor','diverged','main_moved'])('当前 main 对陈旧 PR base 的 %s 判定',async mode=>{
  const current='c'.repeat(40),f=setup([{filename:'docs/readme.md',status:'modified'}]),original=f.options.fetchFn;let reads=0;
  f.options.fetchFn=async(url,options)=>{
   if(url.includes('/git/ref/heads/main'))return {ok:true,json:async()=>({ref:'refs/heads/main',object:{type:'commit',sha:mode==='main_moved'&&++reads===2?head:current}})};
   if(url.includes(`/compare/${base}...${current}`))return {ok:true,json:async()=>({base_commit:{sha:base},merge_base_commit:{sha:mode==='diverged'?head:base},status:mode==='diverged'?'diverged':'ahead'})};
   return original(url,options);
  };
  const promise=readCandidateF1Impact({}, {...identity,base:current},f.options);
  if(mode==='ancestor')expect((await promise).provenance.base_revision).toBe(current);else await expect(promise).rejects.toThrow();
 });
 it.each(['auth','truncated','duplicate','race','stale','unclaimed','rename'])('fails closed for %s',async(reason)=>{const files=[{filename:'apps/api/src/real-business.js',status:'modified'}],opts={};if(reason==='auth')opts.status=401;if(reason==='truncated')opts.count=2;if(reason==='duplicate')files.push(files[0]);if(reason==='race')opts.second={head:{sha:base}};if(reason==='stale')opts.impact={...fresh,freshness:{status:'stale'}};if(reason==='unclaimed')opts.impact={...fresh,unclaimed_files:['apps/api/src/real-business.js']};if(reason==='rename')files[0].status='renamed';const f=setup(files,opts);await expect(readCandidateF1Impact({},identity,f.options)).rejects.toMatchObject({code:'F1_CANDIDATE_IMPACT_UNAVAILABLE',status:409});});
 it('keeps narrowly safe documentation compatible even when mapper has no document anchors',async()=>{const f=setup([{filename:'docs/readme.md',status:'modified'}],{impact:{...fresh,freshness:{status:'unknown'},unclaimed_files:['docs/readme.md']}});const result=await readCandidateF1Impact({},identity,f.options);expect(result.required).toBe(false);expect(result.provenance.basis).toBe('non_executable_documentation');expect(f.requests.some(row=>row.radius)).toBe(false);});
 it('reads every files page before accepting completeness',async()=>{const files=Array.from({length:101},(_,i)=>({filename:`docs/${i}.md`,status:'modified'})),f=setup(files);expect((await readCandidateF1Impact({},identity,f.options)).required).toBe(false);expect(f.requests.filter(x=>x.url?.includes('/files?'))).toHaveLength(2);});
 it('detects a real isolated Git candidate that renames protected source to docs',async()=>{
  const repo=mkdtempSync(join(tmpdir(),'f1-impact-git-'));
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',repo,...args],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@invalid'}}).trim();
  const commit=parent=>{git('add','.');return git('commit-tree',git('write-tree'),...(parent?['-p',parent]:[]),'-m','fixture');};
  try{git('init','-b','main');mkdirSync(dirname(join(repo,F1_SOURCE_PATH)),{recursive:true});writeFileSync(join(repo,F1_SOURCE_PATH),'protected source bytes');const b=commit();mkdirSync(join(repo,'docs'));git('mv',F1_SOURCE_PATH,'docs/innocent.md');const h=commit(b);const diff=git('diff','--name-status','-M',b,h).split('\n').map(line=>{const [status,previous_filename,filename]=line.split('\t');return {status:status.startsWith('R')?'renamed':'modified',filename:filename||previous_filename,...(filename?{previous_filename}:{})};});const f=setup(diff), original=f.options.fetchFn;f.options.fetchFn=async(...args)=>{const r=await original(...args),value=await r.json();if(!Array.isArray(value)){value.base.sha=b;value.head.sha=h;}return {...r,json:async()=>value};};expect((await readCandidateF1Impact({}, {...identity,head:h},f.options)).required).toBe(true);
  }finally{rmSync(repo,{recursive:true,force:true});}
 });
});
