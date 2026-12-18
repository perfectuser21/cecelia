import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('无 marked 的干净源码树能导入登记服务，真正使用链接审查时仍报告依赖缺失',()=>{
  const repo=fileURLToPath(new URL('../../../..',import.meta.url));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qa-clean-import-'));
  try {
    const archive=execFileSync('git',['archive','HEAD','packages/brain'],{cwd:repo,maxBuffer:100*1024*1024});
    execFileSync('tar',['-x','-C',dir],{input:archive});
    for (const file of ['packages/brain/scripts/fleet-worker/poteto-qa-registrar-service.mjs',
      'packages/brain/src/lib/toonflow-link-review.js']) {
      fs.copyFileSync(path.join(repo,file),path.join(dir,file));
    }
    const service=pathToFileURL(path.join(dir,'packages/brain/scripts/fleet-worker/poteto-qa-registrar-service.mjs')).href;
    const review=pathToFileURL(path.join(dir,'packages/brain/src/lib/toonflow-link-review.js')).href;
    const script=`await import(${JSON.stringify(service)}); const {verifyToonflowLinks}=await import(${JSON.stringify(review)});
      try { await verifyToonflowLinks({}); process.exit(2); }
      catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',cwd:dir});
    expect(result.status,result.stderr).toBe(0);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
