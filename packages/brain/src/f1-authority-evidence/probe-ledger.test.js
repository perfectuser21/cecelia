import {createHash} from 'node:crypto';
import {describe,it,expect,vi} from 'vitest';
import {createPotetoQaProbe} from '../../scripts/fleet-worker/poteto-qa-probe.mjs';
import {createPotetoQaLedger} from '../../scripts/fleet-worker/poteto-qa-ledger.mjs';
import {buildF1Evidence} from './evidence.js';
const hash=value=>createHash('sha256').update(value).digest('hex');

function fixture(){
 const files=new Map();
 const layers=['scripted','unexpected_observation','exploration'].map(layer=>{
  const bytes=Buffer.from(`protected ${layer} driver fixture`),driver_path=`packages/brain/scripts/f1-authority/${layer}.mjs`;
  files.set('/protected/'+layer,bytes);
  return {layer,case_id:'f1.'+layer,criterion:'F1 '+layer,driver_path,content_sha256:hash(bytes)};
 });
 const support_files=['runtime','sandbox'].map(name=>{const bytes=Buffer.from(`protected ${name} support fixture`);files.set('/protected/'+name,bytes);return {path:`packages/brain/scripts/f1-authority/${name}.mjs`,content_sha256:hash(bytes)};});
 const authority={schema_version:'f1-authority/v1',digest:'9'.repeat(64),activity_id:'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b',workflow_id:'3c55862e-8507-4e8f-a249-a2db302a0c69',capability_id:'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',activity_version_id:'235ca88b-7d28-4897-ac7d-0bb743f33167',workflow_version_id:'135ca88b-7d28-4897-ac7d-0bb743f33167',revision:'e'.repeat(40),source_set_sha256:'b'.repeat(64),contract_sha256:'c'.repeat(64),layers,support_files};
 const manifest={schema_version:'poteto-qa-cases/v1',repo:'perfectuser21/cecelia',repository:'/protected/repository',image:'sha256:'+'c'.repeat(64),f1_authority:authority,cases:layers.map(layer=>({...layer,fixture:'/protected/'+layer.layer,fixture_sha256:layer.content_sha256,argv:['node','/poteto-qa-case','/poteto-qa-input']}))};
 const input={task_id:'aa1f01f5-b4de-4955-993b-407f95e4a8bf',candidate_revision:'a'.repeat(40),repo:manifest.repo,revision:'a'.repeat(40),qa_run_id:'339ec0ac-d503-4ba8-9ad7-bcb7dda1bb24',stdin:'protected input',stdin_sha256:hash('protected input'),criteria:layers.map(({criterion})=>({criterion})),f1_authority:authority};
 const command=vi.fn(async(_bin,args)=>{
  if(args[2]==='remote')return {code:0,stdout:Buffer.from('https://github.com/'+manifest.repo+'.git')};
  if(args[2]==='fetch')return {code:0};
  if(args[0]==='-C'){
   const layer=layers.find(layer=>args[3]===`${authority.revision}:${layer.driver_path}`);
   const support=support_files.find(file=>args[3]===`${authority.revision}:${file.path}`);
   return {code:layer||support?0:1,stdout:layer?files.get('/protected/'+layer.layer):support?files.get('/protected/'+support.path.split('/').at(-1).replace('.mjs','')):Buffer.alloc(0)};
  }
  return {code:0,stdout:args[0]==='inspect'?Buffer.from('{"Status":"exited","ExitCode":0}'):Buffer.alloc(0)};
 });
 const streamArchive=vi.fn(async options=>{
  const index=Number(options.targetArgs.at(-1).split('-').at(-1));
  return {sourceCode:0,code:0,stdout:Buffer.from(JSON.stringify({schema_version:'f1-driver-result/v1',layer:layers[index].layer,scope:'isolated-backend-http-pg',input_sha256:input.stdin_sha256,status:'PASS',trace:[{action:'controlled transport fixture',observed:{status:200}}]})),stderr:Buffer.alloc(0)};
 });
 return {authority,manifest,input,files,command,streamArchive,probe:()=>createPotetoQaProbe({manifest,command,streamArchive,readFile:file=>files.get(file)})};
}

describe('F1 protected probe pins',()=>{
 it('reads all fixed driver sources then annotates actual observed exits with typed identity',async()=>{
  const f=fixture(),report=await f.probe()(f.input);
  expect(f.command.mock.calls.filter(([,args])=>args[2]==='show')).toHaveLength(5);
  expect(f.streamArchive).toHaveBeenCalledTimes(3);
  const typed=buildF1Evidence(f.authority,{head:f.input.revision,input_sha256:f.input.stdin_sha256,qa_run_id:f.input.qa_run_id},report.observations);
  expect(typed.layers.map(layer=>layer.layer)).toEqual(['scripted','unexpected_observation','exploration']);
  const argv=f.command.mock.calls.find(([,args])=>args[0]==='create')[1];
  expect(argv.slice(-2)).toEqual(['/usr/local/bin/node','/tmp/poteto-qa-case']);
  expect(argv).toContain('--env=POTETO_F1_INPUT=/tmp/poteto-qa-input');
  expect(argv).toContain('--env=POTETO_QA_INPUT='+Buffer.from(f.input.stdin).toString('base64'));
  expect(argv).toContain('--env=POTETO_F1_RUNTIME=/tmp/f1-protected/runtime.mjs');
  expect(argv).toContain('--env=POTETO_F1_AUTHORITY='+JSON.stringify(f.authority));
  expect(argv).toContain('--env=POTETO_F1_RUNTIME_BYTES='+f.files.get('/protected/runtime').toString('base64'));
 });
 it('mixed manifests keep ordinary cases unprivileged and force only F1 protected argv',async()=>{
  const f=fixture(),bytes=Buffer.from('ordinary transport fixture');
  f.files.set('/protected/ordinary',bytes);
  f.manifest.cases.push({criterion:'ordinary',fixture:'/protected/ordinary',fixture_sha256:hash(bytes),argv:['/usr/bin/printf','ordinary']});
  f.input.criteria.push({criterion:'ordinary'});
  f.manifest.cases[0].argv=['/candidate/arbitrary-command','untrusted argument'];
  const original=f.streamArchive.getMockImplementation();
  f.streamArchive.mockImplementation(async options=>options.targetArgs.at(-1).endsWith('-3')?{sourceCode:0,code:0,stdout:Buffer.from('ordinary output'),stderr:Buffer.alloc(0)}:original(options));
  const report=await f.probe()(f.input);
  expect(report.observations).toHaveLength(4);
  const creates=f.command.mock.calls.filter(([,args])=>args[0]==='create').map(([,args])=>args);
  const ordinary=creates[3];
  expect(ordinary).toContain('--user=65534:65534');expect(ordinary).toContain('--cap-drop=ALL');
  expect(ordinary.some(arg=>arg.startsWith('--cap-add=')||arg.startsWith('--env=POTETO_F1_'))).toBe(false);
  expect(ordinary.slice(-2)).toEqual(['/usr/bin/printf','ordinary']);
  for(const args of creates.slice(0,3)){
   expect(args).toContain('--user=0:0');expect(args).toContain('--cap-add=SETUID');expect(args).toContain('--cap-add=SETGID');
   expect(args).toContain('--env=POTETO_F1_RUNTIME=/tmp/f1-protected/runtime.mjs');
   expect(args.slice(-2)).toEqual(['/usr/local/bin/node','/tmp/poteto-qa-case']);
   expect(args).not.toContain('/candidate/arbitrary-command');
  }
 });
 it.each([
  ['partial selection',f=>f.input.criteria.pop()],
  ['different authority',f=>f.input.f1_authority={...f.authority,digest:'0'.repeat(64)}],
 ])('rejects %s before creating a container',async(_label,change)=>{
  const f=fixture();change(f);await expect(f.probe()(f.input)).rejects.toThrow('poteto_qa_probe_f1_authority_untrusted');expect(f.streamArchive).not.toHaveBeenCalled();
 });
 it('rejects a different source blob even with a protected fixture',async()=>{
  const f=fixture();f.command.mockResolvedValueOnce({code:0,stdout:Buffer.from('https://github.com/'+f.manifest.repo+'.git')}).mockResolvedValueOnce({code:0}).mockResolvedValueOnce({code:0,stdout:Buffer.from('different fixed Git source')});
  await expect(f.probe()(f.input)).rejects.toThrow('poteto_qa_probe_f1_driver_source_changed');expect(f.streamArchive).not.toHaveBeenCalled();
 });
 it('retains a real nonzero exit in typed observations and cannot build passing evidence',async()=>{
  const f=fixture();f.command.mockImplementation(async(_bin,args)=>{
   if(args[2]==='remote')return {code:0,stdout:Buffer.from('https://github.com/'+f.manifest.repo+'.git')};
  if(args[2]==='fetch')return {code:0};
  if(args[0]==='-C'){const layer=f.authority.layers.find(layer=>args[3].endsWith(layer.driver_path));const support=f.authority.support_files.find(file=>args[3].endsWith(file.path));return {code:0,stdout:f.files.get('/protected/'+(layer?.layer??support.path.split('/').at(-1).replace('.mjs','')))};}
   return {code:0,stdout:args[0]==='inspect'?Buffer.from('{"Status":"exited","ExitCode":1}'):Buffer.alloc(0)};
  });f.streamArchive.mockImplementation(async options=>{const index=Number(options.targetArgs.at(-1).split('-').at(-1));return {sourceCode:0,code:1,stdout:Buffer.from(JSON.stringify({schema_version:'f1-driver-result/v1',layer:f.authority.layers[index].layer,scope:'isolated-backend-http-pg',input_sha256:f.input.stdin_sha256,status:'FAIL',trace:[{action:'controlled business failure',observed:false}]})),stderr:Buffer.alloc(0)};});
  const report=await f.probe()(f.input);expect(report.observations.every(item=>item.passed===false)).toBe(true);
  expect(()=>buildF1Evidence(f.authority,{head:f.input.revision,input_sha256:f.input.stdin_sha256,qa_run_id:f.input.qa_run_id},report.observations)).toThrow('poteto_qa_f1_observation_invalid');
 });
 it.each([
  ['empty exit0',()=>Buffer.alloc(0)],
  ['malformed exit0',()=>Buffer.from('not a JSON driver report')],
  ['wrong input',_f=>Buffer.from(JSON.stringify({schema_version:'f1-driver-result/v1',layer:'scripted',scope:'isolated-backend-http-pg',input_sha256:'0'.repeat(64),status:'PASS',trace:[{action:'test',observed:true}]}))],
  ['no observations',f=>Buffer.from(JSON.stringify({schema_version:'f1-driver-result/v1',layer:'scripted',scope:'isolated-backend-http-pg',input_sha256:f.input.stdin_sha256,status:'PASS',trace:[]}))],
 ])('rejects %s before producing F1 observations',async(_label,stdout)=>{
  const f=fixture();f.streamArchive.mockResolvedValue({sourceCode:0,code:0,stdout:stdout(f),stderr:Buffer.alloc(0)});
  await expect(f.probe()(f.input)).rejects.toThrow('poteto_qa_f1_driver_report_invalid');
 });
 it('rejects a changed support source before executing any container',async()=>{
  const f=fixture(),original=f.command.getMockImplementation();
  f.command.mockImplementation(async(bin,args)=>args[0]==='-C'&&args[3].endsWith('runtime.mjs')?{code:0,stdout:Buffer.from('changed trusted runtime')}:original(bin,args));
  await expect(f.probe()(f.input)).rejects.toThrow('poteto_qa_probe_f1_support_source_changed');expect(f.streamArchive).not.toHaveBeenCalled();
 });
 it('bounds fixed support and input transport before spawning a container',async()=>{
  const f=fixture();f.input.stdin='x'.repeat(128*1024);f.input.stdin_sha256=hash(f.input.stdin);
  await expect(f.probe()(f.input)).rejects.toThrow('poteto_qa_probe_f1_payload_too_large');expect(f.streamArchive).not.toHaveBeenCalled();
 });
});

describe('QA ledger authoritative F1 read',()=>{
 const identity={task_id:'aa1f01f5-b4de-4955-993b-407f95e4a8bf',repo:'perfectuser21/cecelia',pr:41,base:'d'.repeat(40),head:'a'.repeat(40)};
 it('reads only the authenticated exact candidate authority, including null for non-F1',async()=>{
  const fetchFn=vi.fn(async()=>({ok:true,json:async()=>({...identity,verdict:'pass',authority:null})}));
  const ledger=createPotetoQaLedger({brainUrl:'http://127.0.0.1:5221',brainToken:'fixture-brain',githubToken:'fixture-gh',fetchFn});
  await expect(ledger.readAuthority(identity)).resolves.toBeNull();
  const [url,options]=fetchFn.mock.calls[0];expect(url.pathname).toBe('/api/brain/internal/coding-merge/candidate/authority');expect(url.searchParams.get('head')).toBe(identity.head);expect(options.headers['X-Internal-Token']).toBe('fixture-brain');
 });
 it.each(['task_id','base','head'])('rejects changed %s from the authority read',async field=>{
  const ledger=createPotetoQaLedger({brainUrl:'http://127.0.0.1:5221',brainToken:'fixture-brain',githubToken:'fixture-gh',fetchFn:async()=>({ok:true,json:async()=>({...identity,[field]:'changed',verdict:'pass',authority:null})})});
  await expect(ledger.readAuthority(identity)).rejects.toThrow('poteto_qa_ledger_authority_unconfirmed');
 });
});

it('发行探针在独立目录仅凭受保护的两个模块即可加载', async () => {
  const { copyFileSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const cwd = mkdtempSync(join(tmpdir(), 'standalone-qa-probe-'));
  try {
    for (const file of ['poteto-qa-probe.mjs', 'poteto-qa-cases.mjs']) {
      copyFileSync(new URL('../../scripts/fleet-worker/' + file, import.meta.url), join(cwd, file));
    }
    const load = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import {createPotetoQaProbe} from './poteto-qa-probe.mjs'; if (typeof createPotetoQaProbe !== 'function') process.exit(2)"],
    { cwd, encoding: 'utf8', timeout: 5000 });
    expect(load.status, load.stderr).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('开发运行器按 RECEIPT_FILES 生成的隔离副本可读冻结的结单规则', async () => {
  const { copyFileSync, mkdirSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { dirname, join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { RECEIPT_FILES } = await import('../../scripts/fleet-worker/coding-poteto.cjs');
  const cwd = mkdtempSync(join(tmpdir(), 'coding-receipt-isolated-'));
  try {
    for (const file of RECEIPT_FILES) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      copyFileSync(new URL('../../' + file, import.meta.url), join(cwd, file));
    }
    const load = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import {readCodingSelection} from './src/lib/coding-pathway-completion.js'; if (typeof readCodingSelection !== 'function') process.exit(2)"],
    { cwd, encoding: 'utf8', timeout: 5000 });
    expect(load.status, load.stderr).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
