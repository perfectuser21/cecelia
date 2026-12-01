import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const mode=process.argv[2];
if(!['--check','--write'].includes(mode))throw Error('Use --check or --write');
const sandbox=await fs.readFile(new URL('./sandbox.mjs',import.meta.url));
const runtimePath=new URL('./runtime.mjs',import.meta.url),oldRuntime=await fs.readFile(runtimePath,'utf8');
const runtime=oldRuntime.replace(/const expectedSandbox='[a-f0-9]+';/,`const expectedSandbox='${hash(sandbox)}';`);
if(runtime===oldRuntime&&!oldRuntime.includes(`const expectedSandbox='${hash(sandbox)}';`))throw Error('Sandbox pin missing');
const sourcePath=path.join(root,'packages/brain/f1-authority.json');
const source=JSON.parse(await fs.readFile(sourcePath,'utf8'));
const updates=[[runtimePath,runtime]];
for(const layer of source.layers){
 const driverPath=path.join(root,layer.driver_path),previous=await fs.readFile(driverPath,'utf8');
 const driver=previous;
 if(!driver.includes('POTETO_F1_RUNTIME')||!driver.includes('runProtectedF1Driver'))throw Error('Protected driver entry missing');
 updates.push([driverPath,driver]);layer.content_sha256=hash(driver);
}
updates.push([sourcePath,JSON.stringify(source,null,2)+'\n']);
for(const [file,content] of updates){
 if(mode==='--write')await fs.writeFile(file,content);
 else if(await fs.readFile(file,'utf8')!==content)throw Error('F1 source pin stale: '+file);
}
process.stdout.write(mode==='--write'?'F1 source pins updated\n':'F1 source pins verified\n');
