import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync,execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {createF1Sandbox} from './sandbox.mjs';
import {createPotetoQaProbe} from '../fleet-worker/poteto-qa-probe.mjs';
import {issuePotetoQa,potetoQaObservationDigest} from '../fleet-worker/poteto-qa-issuer.mjs';

test('protected probe executes three real Docker drivers at fixed Git revisions, issuer writes typed HTTP/PG proof',async()=>{
 const s=await createF1Sandbox({fullGit:true});
 try{
  const source=await s.register();assert.equal(source.status,200,JSON.stringify(source.body));
  const authority=await s.authority();
  const base=s.revision,tree=execFileSync('/usr/bin/git',['-C',s.source,'rev-parse','HEAD^{tree}'],{encoding:'utf8'}).trim();
  const head=execFileSync('/usr/bin/git',['-C',s.source,'commit-tree',tree,'-p',base,'-m','test: pinned second fixture revision'],{encoding:'utf8'}).trim();
  execFileSync('/usr/bin/git',['-C',s.source,'update-ref','refs/heads/main',head]);
  s.match.base=base;s.match.head=head;s.result.ship_candidate.head_sha=head;s.result.coding_pathway_verification.head_sha=head;
  await s.pool.query('UPDATE tasks SET payload=jsonb_set(payload,\'{base_sha}\',to_jsonb($2::text)),result=$3 WHERE id=$1',[s.id,base,s.result]);
  const imageTag=process.env.F1_QA_IMAGE||'f1-authority-qa:ci';
  const image=execFileSync('docker',['image','inspect',imageTag,'--format','{{.Id}}'],{encoding:'utf8',timeout:30000}).trim();
  assert.match(image,/^sha256:[a-f0-9]{64}$/);
  const manifest={schema_version:'poteto-qa-cases/v1',repo:s.match.repo,repository:s.source,image,f1_authority:authority,cases:[]};
  for(const layer of authority.layers){
   const fixture=path.join(s.root,layer.layer+'.mjs');
   await fs.writeFile(fixture,execFileSync('/usr/bin/git',['-C',s.source,'show',authority.revision+':'+layer.driver_path]));
   manifest.cases.push({...layer,fixture,fixture_sha256:layer.content_sha256,argv:['node','/poteto-qa-case','/poteto-qa-input']});
  }
  const actualDriverReports=[];
  const probe=createPotetoQaProbe({manifest,command:fixtureTransport(s,observedDocker(actualDriverReports)),docker:process.env.F1_DOCKER_BIN||'docker'});
  const executions=[];
  const stdin=JSON.stringify({purpose:'isolated F1 backend contract verification',seed:0xF12026});
  const envelope=await issuePotetoQa({pin:{task_id:s.id,...s.match,authority_digest:authority.digest},qaActor:'fixture:independent-qa',stdin},{
   signingKey:s.privateKey,
   readPullRequest:async()=>({repo:s.match.repo,pr:s.match.pr,base,head,state:'OPEN',merged:false}),
   readTask:async()=> (await s.pool.query('SELECT * FROM tasks WHERE id=$1',[s.id])).rows[0],
   readAuthority:async()=>{const response=await s.client('get','/candidate/authority').query(s.match);assert.equal(response.status,200);return response.body.authority;},
   runRevision:async input=>{
    const report=await probe({repo:input.repo,task_id:input.task_id,candidate_revision:input.candidate_revision,revision:input.revision,qa_run_id:input.qa_run_id,stdin:input.stdin,
     stdin_sha256:createHash('sha256').update(input.stdin).digest('hex'),criteria:input.criteria,f1_authority:input.f1_authority});
    assert.equal(report.observations.length,3);assert.ok(report.observations.every(item=>item.passed),JSON.stringify(actualDriverReports));
    const result={provider:'codex',code:0,...report,actor:input.qa_actor};
    // Native model judgment is an explicit local fixture; all business observations above are real Docker executions.
    result.stdout=[{type:'thread.started',thread_id:randomUUID()},{type:'turn.started'},
     {type:'item.completed',item:{type:'agent_message',text:JSON.stringify({verdict:'PASS',evidence_sha256:potetoQaObservationDigest(result)})}},
     {type:'turn.completed'}].map(JSON.stringify).join('\n');
    executions.push({revision:input.revision,observations:report.observations.map(item=>({...item,bytes:item.bytes.toString('base64')}))});
    return result;
   },
   writeProof:async({independent_e2e})=>{const response=await s.client('post','/candidate/independent').query(s.match).send({independent_e2e});return response.status===200&&response.body.verdict==='pass';},
  });
  const stored=(await s.pool.query("SELECT result->'independent_e2e' AS envelope FROM tasks WHERE id=$1",[s.id])).rows[0].envelope;
  assert.deepEqual(stored,envelope);
  const checked=await s.client('get','/candidate/independent').query(s.match);assert.equal(checked.status,200);
  const body=JSON.parse(Buffer.from(envelope.body,'base64url'));assert.equal(body.f1_authority.layers.length,3);
  const evidence={scope:'real Docker/HTTP/PG/local-Git, fixture signer and fixture native judgment; not production QA',image,base,head,authority,
   executions,driver_reports:actualDriverReports,typed_proof:body.f1_authority,http_readback:checked.body};
  if(process.env.F1_EVIDENCE_DIR){await fs.mkdir(process.env.F1_EVIDENCE_DIR,{recursive:true});await fs.writeFile(process.env.F1_EVIDENCE_DIR+'/probe-issuer.json',JSON.stringify(evidence,null,2));}
 }finally{await s.close();}
});


test('protected real Docker observers reject broken business validation and candidate early exit',async()=>{
 const s=await createF1Sandbox({fullGit:true});
 try {
  assert.equal((await s.register()).status,200);const authority=await s.authority();
  const image=execFileSync('docker',['image','inspect',process.env.F1_QA_IMAGE||'f1-authority-qa:ci','--format','{{.Id}}'],{encoding:'utf8'}).trim();
  const cases=[];
  for(const layer of authority.layers){
   const fixture=path.join(s.root,layer.layer+'.mjs');
   await fs.writeFile(fixture,execFileSync('/usr/bin/git',['-C',s.source,'show',authority.revision+':'+layer.driver_path]));
   cases.push({...layer,fixture,fixture_sha256:layer.content_sha256,argv:['node','/poteto-qa-case','/poteto-qa-input']});
  }
  const driverReports=[];
  const command=async(bin,args)=>{
   if(args[0]==='rm'){
    const bytes=execFileSync(bin,['logs',args.at(-1)],{encoding:'utf8',maxBuffer:4*1024*1024});
    driverReports.push(JSON.parse(bytes));
   }
   return new Promise(resolve=>execFile(bin,args,{encoding:'buffer',maxBuffer:4*1024*1024,timeout:90000},(error,stdout,stderr)=>resolve({code:error?(Number.isInteger(error.code)?error.code:null):0,stdout,stderr})));
  };
  const probe=createPotetoQaProbe({manifest:{schema_version:'poteto-qa-cases/v1',repo:s.match.repo,repository:s.source,image,f1_authority:authority,cases},command:fixtureTransport(s,command),docker:process.env.F1_DOCKER_BIN||'docker'});
  const results=[];
  for(const mutation of [
   {name:'validation-bypass',file:'packages/brain/src/f1-authority-evidence/evidence.js',change:bytes=>bytes.replace('export function validateF1Evidence(proof,authority,identity){','export function validateF1Evidence(proof,authority,identity){ return true;')},
   {name:'candidate-early-exit',file:'packages/brain/scripts/f1-authority/target.mjs',change:bytes=>'process.exit(0);\n'+bytes},
  ]){
   const file=path.join(s.source,mutation.file),original=await fs.readFile(file,'utf8');
   const changed=mutation.change(original);assert.notEqual(changed,original);await fs.writeFile(file,changed);
   execFileSync('/usr/bin/git',['-C',s.source,'add',mutation.file]);
   const tree=execFileSync('/usr/bin/git',['-C',s.source,'write-tree'],{encoding:'utf8'}).trim();
   const revision=execFileSync('/usr/bin/git',['-C',s.source,'commit-tree',tree,'-p',s.revision,'-m',mutation.name],{encoding:'utf8'}).trim();
   const stdin='{"purpose":"controlled real implementation mutation"}';
   const reportStart=driverReports.length;
   const report=await probe({repo:s.match.repo,task_id:s.id,candidate_revision:revision,revision,qa_run_id:randomUUID(),stdin,stdin_sha256:createHash('sha256').update(stdin).digest('hex'),criteria:authority.layers.map(({criterion})=>({criterion})),f1_authority:authority});
   assert.equal(report.observations.length,3);
   const failed=report.observations.filter(item=>!item.passed);assert.ok(failed.length>=1);
   const expected=mutation.name==='validation-bypass'?/missing observed layer|explore missing/:/F1_CANDIDATE_EXIT:0/;
   // Capture real protected stdout rather than inferring a red result from collection or imports.
   const artifacts=report.observations.map(item=>JSON.parse(item.bytes));
   const actualReports=driverReports.slice(reportStart);
   assert.ok(actualReports.some(report=>report.status==='FAIL'&&expected.test(JSON.stringify(report.trace))),JSON.stringify(actualReports));
   assert.ok(failed.every(item=>item.observation==='exit=1'));
   results.push({mutation:mutation.name,revision,collected:report.observations.length,failed:failed.length,expected_business_failure:String(expected),artifacts,driver_reports:actualReports});
   await fs.writeFile(file,original);execFileSync('/usr/bin/git',['-C',s.source,'add',mutation.file]);
  }
  if(process.env.F1_EVIDENCE_DIR){await fs.mkdir(process.env.F1_EVIDENCE_DIR,{recursive:true});await fs.writeFile(process.env.F1_EVIDENCE_DIR+'/mutants.json',JSON.stringify(results,null,2));}
 }finally {await s.close();}
});

function observedDocker(reports){return async(bin,args)=>{
 if(args[0]==='rm'){
  const bytes=execFileSync(bin,['logs',args.at(-1)],{encoding:'utf8',maxBuffer:4*1024*1024});
  reports.push(bytes?JSON.parse(bytes):{status:'FAIL',trace:[{message:'empty protected stdout'}]});
 }
 return new Promise(resolve=>execFile(bin,args,{encoding:'buffer',maxBuffer:4*1024*1024,timeout:90000},(error,stdout,stderr)=>resolve({code:error?(Number.isInteger(error.code)?error.code:null):0,stdout,stderr})));
};}

// The production probe verifies the canonical origin, but both fixture commits only exist in the private local repository.
function fixtureTransport(s,run){
 return async(bin,args)=>{
  if(args[2]!=='fetch')return run(bin,args);
  assert.equal(bin,'/usr/bin/git');
  assert.deepEqual(args.slice(0,-1),['-C',s.source,'fetch','--no-tags','--force','https://github.com/'+s.match.repo+'.git']);
  assert.match(args.at(-1),/^[0-9a-f]{40}$/);
  return run(bin,['-C',s.source,'fetch','--no-tags','--force',s.source,args.at(-1)]);
 };
}
