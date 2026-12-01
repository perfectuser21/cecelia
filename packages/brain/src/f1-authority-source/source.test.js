import {describe,it,expect} from 'vitest';
import {F1_IDENTITY,F1_LAYERS,F1_PROMISE,validateF1Definition} from './policy.js';
import {registerF1AuthoritySource,taskRequiresF1} from './source.js';
import {servingF1FileUrl} from './git-source.js';
function definition(){return {schema_version:'f1-authority/v1',workflow_id:F1_IDENTITY.workflow_id,activity_id:F1_IDENTITY.activity_id,capability_id:F1_IDENTITY.capability_id,promise:F1_PROMISE,layers:F1_LAYERS.map(layer=>({layer,case_id:`f1.${layer}`,criterion:`F1 ${layer}`,driver_path:`packages/brain/scripts/f1-authority/${layer}.mjs`,content_sha256:'a'.repeat(64)}))};}
describe('F1 fixed source contract',()=>{
 it('retains all original authority identities and three protected case identities',()=>{expect(validateF1Definition(definition()).layers.map(x=>x.layer)).toEqual(F1_LAYERS);});
 it.each(['missing','duplicate','other-activity','other-promise','path','extra'])('rejects an invalid authority contract (%s)',reason=>{const d=definition();if(reason==='missing')d.layers.pop();if(reason==='duplicate')d.layers[2]=d.layers[0];if(reason==='other-activity')d.activity_id='00000000-0000-4000-8000-000000000001';if(reason==='other-promise')d.promise='签名通过即可';if(reason==='path')d.layers[0].driver_path='../other.mjs';if(reason==='extra')d.callable=true;expect(()=>validateF1Definition(d)).toThrow();});
});
describe('F1 canonical scope and registration boundary',()=>{
 it('does not use payload map_scope to opt into F1 authority',async()=>{const queries=[];const db={query:async(...args)=>{queries.push(args);return {rows:[{canonical_f1_required:false,canonical_f1_route_valid:true}]};}};expect(await taskRequiresF1(db,{id:'67ec84a2-3877-4145-b82b-18e148211b76',payload:{map_scope:['F1']}})).toBe(false);expect(queries[0][0]).toContain('harness_impact_contracts');});
 it('uses the original server contract assertion even if payload opts out',async()=>{const db={query:async()=>({rows:[{canonical_f1_required:true,canonical_f1_route_valid:true}]})};expect(await taskRequiresF1(db,{id:'67ec84a2-3877-4145-b82b-18e148211b76',payload:{map_scope:[]}})).toBe(true);});
 it('preserves non-F1 router paths selected by the actual server SQL alias',async()=>{const db={query:()=>{throw Error('unexpected source lookup');}};expect(await taskRequiresF1(db,{canonical_f1_required:false})).toBe(false);});
 it('refuses invalid server routing pointers before a non-F1 alias can suppress the guard',async()=>{await expect(taskRequiresF1({}, {canonical_f1_required:false,canonical_f1_route_valid:false})).rejects.toMatchObject({code:'F1_AUTHORITY_UNAVAILABLE'});});
 it('rejects caller-defined source path and serialized main witness',async()=>{await expect(registerF1AuthoritySource({}, {revision:'a'.repeat(40),expected_registry_sha256:'b'.repeat(64),actor:'fixture',mode:'trusted_main',main_run_id:1,source_path:'other.json'})).rejects.toMatchObject({code:'F1_SOURCE_INPUT_INVALID'});});
 it('never treats a production callback boolean as trusted main admission',async()=>{await expect(registerF1AuthoritySource({}, {revision:'a'.repeat(40),expected_registry_sha256:'b'.repeat(64),actor:'fixture',mode:'trusted_main',main_run_id:1},{checkMain:()=>true})).rejects.toMatchObject({code:'F1_SOURCE_OPTIONS_INVALID'});});
});
describe('serving Brain package layout',()=>{
 it('locates policy bytes in the repository Brain package',()=>{expect(servingF1FileUrl('packages/brain/src/routes/coding-merge-gate.js','file:///repo/packages/brain/src/f1-authority-source/git-source.js').href).toBe('file:///repo/packages/brain/src/routes/coding-merge-gate.js');});
 it('locates identical policy bytes in the flattened production image',()=>{expect(servingF1FileUrl('packages/brain/src/routes/coding-merge-gate.js','file:///app/src/f1-authority-source/git-source.js').href).toBe('file:///app/src/routes/coding-merge-gate.js');});
});

import {validateF1MainSnapshot} from './main-snapshot.js';
describe('protected main source snapshot',()=>{
 it('refuses an old generic snapshot without exact F1 bytes',()=>{expect(validateF1MainSnapshot({schema_version:1,repo:F1_IDENTITY.repo,revision:'a'.repeat(40),status:'verified',gaps:[]},'a'.repeat(40),[])).toBe(false);});
});
import {buildF1MainSnapshot} from './main-snapshot.js';
import {F1_SOURCE_PATH,F1_RUNTIME_PATHS} from './policy.js';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
describe('real Git protected-main source publisher',()=>{
 it('publishes exact source bytes; refuses digest tamper and non-main history',()=>{
  const repo=mkdtempSync(join(tmpdir(),'f1-main-source-'));
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',repo,...args],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@invalid'}}).trim();
  const save=(p,b)=>{mkdirSync(dirname(join(repo,p)),{recursive:true});writeFileSync(join(repo,p),b);};
  const commit=()=>{git('add','.');return git('commit-tree',git('write-tree'),'-m','isolated source fixture');};
  try{
   git('init','-b','main');const doc=definition();
   for(const p of F1_RUNTIME_PATHS)save(p,`fixture ${p}`);
   for(const layer of doc.layers){const bytes=`fixture ${layer.layer}`;save(layer.driver_path,bytes);layer.content_sha256=createHash('sha256').update(bytes).digest('hex');}
   save(F1_SOURCE_PATH,JSON.stringify(doc));const revision=commit();git('update-ref','refs/remotes/origin/main',revision);
   const snapshot=buildF1MainSnapshot(repo,revision),bindings=snapshot.f1_bindings;
   expect(validateF1MainSnapshot(snapshot,revision,bindings)).toBe(true);
   expect(snapshot.purpose).toBe('f1_source_provenance_only');
   expect(validateF1MainSnapshot({...snapshot,f1_bindings:bindings.slice(1)},revision,bindings)).toBe(false);
   expect(validateF1MainSnapshot(snapshot,'b'.repeat(40),bindings)).toBe(false);
   save(doc.layers[0].driver_path,'altered protected driver');const bad=commit();git('update-ref','refs/remotes/origin/main',bad);
   expect(()=>buildF1MainSnapshot(repo,bad)).toThrow('F1_SOURCE_CONTENT_MISMATCH');
   git('update-ref','refs/remotes/origin/main',revision);
   expect(()=>buildF1MainSnapshot(repo,bad)).toThrow();
  }finally{rmSync(repo,{recursive:true,force:true});}
 });
});
