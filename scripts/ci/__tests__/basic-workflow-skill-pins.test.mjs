import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dirname} from 'node:path';
import {existsSync,rmSync} from 'node:fs';
import {prepareImplementationSkillCache,readImplementationSource} from '../implementation-skill-source.mjs';
import {foundationFixture} from './pilot-foundation.fixture.mjs';

test('Commander 从固定提交预取各条独立版本，工作区文件不得影响预取或覆盖默认锁',t=>{
 const f=foundationFixture(t,{native:true,archived:true});
 const root=f.git(f.cache,'rev-parse','HEAD'),requested=[];
 f.put(f.root,'product-map/workflow-skill-sources.json','untrusted checkout');
 const prior=process.env.SKILLS_SOURCE_SSH_KEY;
 t.after(()=>{if(prior===undefined)delete process.env.SKILLS_SOURCE_SSH_KEY;else process.env.SKILLS_SOURCE_SSH_KEY=prior;});
 process.env.SKILLS_SOURCE_SSH_KEY='fixture-only';
 const cache=prepareImplementationSkillCache(f.root,f.repo,[f.B],{fetchSource:(dir,sha)=>{
  requested.push(sha);if(!existsSync(dir+'/.git'))f.git(dir,'init','-q');
  f.git(dir,'fetch','--quiet','--no-tags','--depth=1',f.cache,sha);
 }});
 t.after(()=>rmSync(dirname(cache),{recursive:true,force:true}));
 assert.deepEqual(requested,[root,f.central]);
 assert.equal(f.git(cache,'show',f.central+':'+f.source),f.content);
 assert.equal(readImplementationSource(f.root,f.B,f.skill,{source:cache}).toString(),'changed central skill');
});

test('固定工作流来源非法时在取源前拒绝',t=>{
 const f=foundationFixture(t,{native:true});
 for(const data of ['{',[],{douyin_video_processing:'main'},{douyin_video_processing:[f.central]},{unknown:f.central}]){
  f.put(f.root,'product-map/workflow-skill-sources.json',typeof data==='string'?data:JSON.stringify(data));
  const revision=f.commit(f.root);
  assert.throws(()=>prepareImplementationSkillCache(f.root,f.repo,[revision],{fetchSource:()=>assert.fail('不应取源')}),/SKILL_CACHE_WORKFLOW_PINS_INVALID/);
 }
});
