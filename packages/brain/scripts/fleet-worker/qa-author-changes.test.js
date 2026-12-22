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

function renamedFixture(overrides={},corrupt=false) {
  const binding={repo:'org/repo',pr:41,head:'a'.repeat(40)};
  const content=Buffer.from('export const state = "ready";');
  const sha=createHash('sha1').update('blob '+content.length+'\0').update(content).digest('hex');
  const file={filename:'tests/new.test.js',previous_filename:'tests/old.test.js',status:'renamed',sha,
    patch:'@@ -1 +1 @@\n-export const state = "old";\n+'+content,additions:1,deletions:1,changes:2,...overrides};
  const reads=[];
  const ledger={readGitHub:async url=>{
    if(url.includes('/pulls/'))return [file];
    reads.push(url);
    return {type:'file',path:file.filename,sha,size:content.length,encoding:'base64',
      content:(corrupt?Buffer.alloc(content.length,65):content).toString('base64')};
  }};
  return {binding,content,file,reads,result:readCandidateChanges(ledger,binding,1,['state ready'])};
}

it.each(['tests/new.test.js','src/state.ts'])('改名文件只按候选提交的新路径读取源码 %s',async filename=>{
  const {binding,content,file,reads,result}=renamedFixture({filename});
  expect(await result).toEqual([{path:filename,patch:file.patch,truncated:false,source:content.toString(),source_truncated:false}]);
  expect(reads).toEqual(['/repos/org/repo/contents/'+filename+'?ref='+binding.head]);
});

it.each([{previous_filename:'secrets/old.js'},{filename:'credentials/new.js'},{sha:undefined},{previous_filename:undefined}])(
  '改名路径敏感或元数据不完整时仅保留补丁 %j',async overrides=>{
    const {file,reads,result}=renamedFixture(overrides);
    expect(await result).toEqual([{path:file.filename,patch:file.patch,truncated:false}]);
    expect(reads).toEqual([]);
  });

it('改名源码字节与 Git 摘要不符时拒绝',async()=>{
  await expect(renamedFixture({},true).result).rejects.toMatchObject({authorExitCode:82});
});

it('改名没有补丁时拒绝且不读源码',async()=>{
  const {reads,result}=renamedFixture({patch:undefined});
  await expect(result).rejects.toMatchObject({authorExitCode:82});
  expect(reads).toEqual([]);
});

it('纯中文判据在源码预算内保留测试引用的既有入口，不按新增模块或未改动路径挤掉入口',async()=>{
  const binding={repo:'org/repo',pr:41,head:'a'.repeat(40)};
  const content=Buffer.from('export const read = x => x;');
  const sha=createHash('sha1').update('blob '+content.length+'\0').update(content).digest('hex');
  const entry='src/reader.js';
  const files=[
    ...Array.from({length:9},(_,i)=>({filename:'src/module'+i+'.js',status:'added',sha,patch:'+export const x=1;'})),
    {filename:entry,status:'modified',sha,patch:'+export const enabled=true;'},
    {filename:'tests/client.test.js',status:'added',sha,patch:[
      "+import {x} from '../src/module0.js';", "+import {y} from '../src/module1.js';",
      "+import {z} from '../src/outside.js';", "+import {read} from '../src/reader.js';"
    ].join('\n')},
  ];
  const reads=[];
  const changes=await readCandidateChanges({readGitHub:async url=>{
    if(url.includes('/files?'))return files;
    const path=url.split('/contents/')[1].split('?')[0];
    reads.push(path);
    return {type:'file',path,sha,size:content.length,encoding:'base64',content:content.toString('base64')};
  }},binding,files.length,['从原验收入口读回结果']);
  expect(reads).toHaveLength(8);
  expect(reads).not.toContain('src/outside.js');
  expect(changes.find(row=>row.path===entry)?.source).toBe(content.toString());
});
