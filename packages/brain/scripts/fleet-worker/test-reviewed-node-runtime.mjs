// Used by the native image CI job; the snapshot and case execute only inside the production sandbox.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {casePin} from './poteto-qa-cases.mjs';
import {createPotetoQaProbe} from './poteto-qa-probe.mjs';
import {proposedCase} from './poteto-qa-registrar.mjs';
import {replayReviewedCases} from './poteto-qa-registrar-replay.mjs';

const exec = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const reference = process.argv[2];
assert.ok(reference, '需要本次实际构建或预先固定的本地镜像');
const image = (await exec('docker',['image','inspect','--format={{.Id}}',reference])).stdout.trim();
assert.match(image,/^sha256:[a-f0-9]{64}$/);
const root = fs.mkdtempSync(path.join(os.tmpdir(),'qa-node-runtime-'));
const repo = 'perfectuser21/cecelia';
const origin = 'https://github.com/' + repo + '.git';
const git = (...args) => exec('git',['-C',root,'-c','user.name=Fixture','-c','user.email=test@example.invalid',
  '-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args]);

try {
  await git('init','-q');
  await git('remote','add','origin',origin);
  fs.writeFileSync(path.join(root,'product.cjs'),"try{require('omitted-optional')}catch{};module.exports=0;");
  fs.writeFileSync(path.join(root,'esm.mjs'),"export const v=1;try{await import('omitted-optional')}catch{}");
  fs.writeFileSync(path.join(root,'broken.cjs'),"module.exports=require('absent-transitive');");
  fs.writeFileSync(path.join(root,'broken.mjs'),"export * from 'absent-transitive';");
  fs.writeFileSync(path.join(root,'syntax.cjs'),"module.exports = ;");
  fs.writeFileSync(path.join(root,'init.mjs'),"throw Error('initialization failed');");
  fs.writeFileSync(path.join(root,'nested-syntax.cjs'),"module.exports=require('./syntax.cjs');");
  fs.writeFileSync(path.join(root,'nested-init.mjs'),"export * from './init.mjs';");
  fs.writeFileSync(path.join(root,'public.cjs'),"exports.call = () => { throw Error('business red'); };");
  await git('add','.'); await git('commit','-qm','base');
  const base = (await git('rev-parse','HEAD')).stdout.trim();
  fs.appendFileSync(path.join(root,'product.cjs'),'module.exports=1;');
  await git('add','.'); await git('commit','-qm','head');
  const head = (await git('rev-parse','HEAD')).stdout.trim();

  const manifest = {schema_version:'poteto-qa-cases/v3',repo,repository:root,image,registrations:[],
    cases:[{id:'unused-static',criterion:'其他旧项',argv:['node','/poteto-qa-case'],fixture:'/not-read',fixture_sha256:hash('')}]};
  const binding = {repo,task_id:randomUUID(),base,head,author_run_id:randomUUID()};
  async function command(bin,args,options) {
    if (bin === 'git' && args.includes('fetch')) {
      // Resolve the two real Git objects from the offline fixture instead of authenticating to GitHub.
      assert.ok(args.includes(origin) && [base,head].includes(args.at(-1)));
      args = args.map(value => value === origin ? root : value);
    }
    try {return {code:0,...await exec(bin,args,options)};}
    catch (error) {return {code:error.code,stdout:error.stdout,stderr:error.stderr};}
  }
  const probeFactory = options => createPotetoQaProbe({...options,command,git:'git',docker:'docker'});
  const criterion = '产品实际读取为 1';
  const assertion = source => ({criterion,assertion:{kind:'node_behavior',source}});
  const behavior = assertion("const assert=require('node:assert/strict');(async()=>{assert.equal((await import('./esm.mjs')).v,1);assert.equal(require('./product.cjs'),1);})();");
  const entry = proposedCase(binding,behavior);
  assert.deepEqual(entry.case.fixtureBytes,Buffer.from(behavior.assertion.source));
  assert.notEqual(entry.registration.case_pin.value,casePin({...entry.case,argv:['node','/poteto-qa-case']}));
  const heading = proposedCase(binding,{criterion,assertion:{kind:'markdown_heading',path:'README.md',level:2,text:'test'}});
  assert.deepEqual(heading.case.argv,['node','/poteto-qa-case']);
  const replay = await replayReviewedCases({...binding,proposals:[behavior]}, {readManifest:()=>manifest,probeFactory});
  assert.deepEqual([replay[0].base_exit,replay[0].head_exit],[1,0]);
  const issueEntry = (entry,revision) => probeFactory({manifest,loadRegistration:()=>entry})(
    {repo,task_id:binding.task_id,qa_run_id:binding.author_run_id,revision,candidate_revision:head,
      stdin:'{}',stdin_sha256:hash('{}'),criteria:[{criterion}]});
  const issuance = (proposal,revision) => issueEntry(proposedCase(binding,proposal),revision);
  assert.equal((await issuance(behavior,head)).observations[0].passed,true);
  const legacyBytes = Buffer.from("require('node:assert/strict').equal(require(process.cwd()+'/product.cjs'),1);");
  const legacyCase = {...entry.case, argv:['node','/poteto-qa-case'],fixtureBytes:legacyBytes,fixture_sha256:hash(legacyBytes)};
  const legacyPin = {kind:'sha256',value:casePin(legacyCase)};
  const previous = await issueEntry({case:legacyCase,registration:{...entry.registration,case_pin:legacyPin}},head);
  assert.equal(previous.observations[0].passed,true);
  assert.deepEqual(previous.observations[0].case_pin,legacyPin);
  assert.equal((await issuance(assertion("require('./public.cjs').call();"),head)).observations[0].passed,false);
  for (const source of [
    "try{require('./broken.cjs')}catch{process.exit(1)}",
    "try{require('absent-direct')}catch{process.exit(0)}",
    "import('./broken.mjs').catch(()=>{process.exit(0)})",
    "import('absent-direct').catch(()=>{process.exit(1)})",
    "try{require('./nested-syntax.cjs')}catch{process.exit(1)}",
    "import('./nested-init.mjs').catch(()=>{process.exit(1)})",
  ]) await assert.rejects(issuance(assertion(source),head),/poteto_qa_probe_exit_unconfirmed/);
  console.log('通过：受审原字节、版本化 pin、两版业务红绿、产品可选依赖与六种加载失败拒绝。');
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
