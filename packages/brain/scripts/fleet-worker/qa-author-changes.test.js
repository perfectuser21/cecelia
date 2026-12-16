import {it, expect} from 'vitest';
import {createHash} from 'node:crypto';
import {readCandidateChanges} from './qa-author-changes.mjs';
import {createPotetoQaLedger} from './poteto-qa-ledger.mjs';

it.each(['complete','empty','duplicate','corrupt'])('第二页入口经完整清单校验后才按候选版本读取源码 %s',async mode=>{
  const binding={repo:'org/repo',pr:41,head:'a'.repeat(40)};
  const first=Array.from({length:100},(_,i)=>({filename:'docs/'+i+'.md',patch:'doc'}));
  const content=Buffer.from('export const state = "ready";');
  const sha=createHash('sha1').update('blob '+content.length+'\0').update(content).digest('hex');
  const file={filename:'src/state.js',status:'added',sha,patch:'@@ -0,0 +1 @@\n+'+content,additions:1,deletions:0,changes:1};
  const requests=[];
  const ledger=createPotetoQaLedger({brainUrl:'http://x.invalid',brainToken:'x',githubToken:'x',fetchFn:async url=>{
    requests.push(url.pathname+url.search);
    if(url.pathname.endsWith('/files')){
      if(url.searchParams.get('page')==='1')return Response.json(first);
      return Response.json(mode==='empty'?[]:[mode==='duplicate'?first[0]:file]);
    }
    return Response.json({type:'file',path:file.filename,sha,size:content.length,encoding:'base64',
      content:(mode==='corrupt'?Buffer.alloc(content.length,65):content).toString('base64')});
  }});
  const result=readCandidateChanges(ledger,binding,101,['state ready']);
  if(mode==='complete'){
    const changes=await result;
    expect(changes).toHaveLength(101);
    expect(changes.find(row=>row.path===file.filename)).toMatchObject({patch:file.patch,source:content.toString()});
  }else await expect(result).rejects.toMatchObject({authorExitCode:82});
  expect(requests).toEqual(['/repos/org/repo/pulls/41/files?per_page=100&page=1',
    '/repos/org/repo/pulls/41/files?per_page=100&page=2',
    ...(['complete','corrupt'].includes(mode)?['/repos/org/repo/contents/src/state.js?ref='+binding.head]:[])]);
});
