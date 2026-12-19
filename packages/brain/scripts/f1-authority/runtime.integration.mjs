import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {test} from 'node:test';
import {runF1Layer} from './runtime.mjs';
for(const layer of ['scripted','unexpected_observation','exploration']){
 test('F1 protected '+layer+' drives actual isolated HTTP/PG/Git behavior',async()=>{
  const result=await runF1Layer(layer);
  assert.equal(result.layer,layer);assert.equal(result.scope,'isolated_http_pg_git');
  assert.ok(result.trace.length>=5);
  if(process.env.F1_EVIDENCE_DIR){await fs.mkdir(process.env.F1_EVIDENCE_DIR,{recursive:true});await fs.writeFile(process.env.F1_EVIDENCE_DIR+'/'+layer+'.json',JSON.stringify(result,null,2));}
 });
}
