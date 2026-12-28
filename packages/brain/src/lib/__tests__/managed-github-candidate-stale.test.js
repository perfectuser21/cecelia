import {afterEach,it,expect,vi} from 'vitest';
vi.mock('../../github-credentials.js',()=>({resolveGitHubToken:async()=> 'fixture-token'}));
import {verifyGitHubCandidate} from '../managed-github-candidate.js';
const repo='perfectuser21/cecelia',head='a'.repeat(40),main='b'.repeat(40),old='c'.repeat(40),pr=42;
const identity={repo,pr,head,url:`https://github.com/${repo}/pull/${pr}`};
afterEach(()=>vi.unstubAllGlobals());
it.each(['same','ancestor','diverged','main_moved'])('实际候选门禁复核 PR 基线 %s',async mode=>{
 let mainReads=0;const pull={number:pr,html_url:identity.url,state:'open',draft:false,merged:false,
  head:{sha:head,ref:'cp-test',repo:{full_name:repo}},base:{sha:mode==='same'?main:old,ref:'main',repo:{full_name:repo,default_branch:'main'}}};
 vi.stubGlobal('fetch',async url=>{const path=new URL(url).pathname;let body;
  if(path.endsWith('/git/ref/heads/main'))body={ref:'refs/heads/main',object:{type:'commit',sha:mode==='main_moved'&&++mainReads===2?head:main}};
  else if(path.includes('/compare/'))body={base_commit:{sha:old},merge_base_commit:{sha:mode==='diverged'?head:old},status:mode==='diverged'?'diverged':'ahead'};
  else body=pull;return {ok:true,json:async()=>structuredClone(body)};});
 expect(await verifyGitHubCandidate(identity,main,'cp-test')).toBe(['same','ancestor'].includes(mode));
});
