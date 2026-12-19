// Brain 和 GitHub 数据均为合成。
const fs = require('node:fs');
const {randomUUID} = require('node:crypto');
const work = process.cwd(), root = work + '/packages/brain/';
require('./qa-author-cli-boundaries.cjs')(work, root);
{
 const author=require(root+'scripts/fleet-worker/qa-author-contract.cjs');
 const id=randomUUID(),dev=randomUUID(),repo='perfectuser21/zenithjoy-skills',base='b'.repeat(40),head='a'.repeat(40),criterion='state ready',actor='headed:developer',pr=41,pr_url=`https://github.com/${repo}/pull/${pr}`;
 const evidence=[{criterion,ref:'/x',sha256:'b'.repeat(64)}],selection={source_revision:head,playbook:'bug-fix',intent:'fix',actor,acceptance:[criterion]},proof={source_revision:head,playbook:'bug-fix',task_id:id,verdict:'pass',evidence};
 const result={coding_pathway_selection:selection,ship_candidate:{schema_version:1,task_id:id,stage:'candidate',actor,repo,pr_number:pr,pr_url,head_sha:head,pr_state:'OPEN',merged:false,evidence:evidence.map(x=>({path:x.ref,sha256:x.sha256}))},coding_pathway_stage_verification:{...proof,actor,pr_url,head_sha:head,stage:'candidate',verdict:'recorded',evidence,pending_criteria:[]}};
 const task={id,task_type:'codex_dev',status:'in_progress',executor_kind:'external-worker',claimed_by:actor,result,payload:{registered_coding:true,work_kind:'coding_mutation',base_repo:repo,repo:'zenithjoy-skills',base_sha:base,base_ref:'refs/heads/main',mode:'headless',current_run_id:dev}};
 result.coding_pathway_qa_failure={code:'CODING_MERGE_INDEPENDENT_CASE_MISSING',exit_code:78,repo,pr,base,head,development_run_id:dev,run_id:randomUUID(),criteria_sha256:author.criteriaDigest(selection.acceptance)};
 const binding=author.authorBinding(task);if(!binding)throw Error('fixture-binding');
 const child={id:binding.author_task_id,parent_task_id:id,status:'in_progress',executor_kind:'external-worker',task_type:'codex_test_gen',claimed_by:author.OWNER,payload:{registered_qa_author:binding}};
 const {criteria,...wire}=binding;const pin={...wire,phase:'case-author',run_id:author.authorRunId(task,binding,0)};
 const files=require('./qa-author-cli-data.cjs')();let pages=[],count=files.length;
 const sample=Buffer.from('export function readState(){return "ready"}');
 const sha=require('node:crypto').createHash('sha1').update('blob '+sample.length+'\0').update(sample).digest('hex');
 if(['source','corrupted'].includes(process.env.QA_CLI_FIXTURE_MODE))Object.assign(files.at(-1),{status:'modified',sha});
 if(process.env.QA_CLI_FIXTURE_MODE==='short-patch')Object.assign(files.at(-1),{
   patch:'@@ -1 +1,2 @@\n-old\n+first',additions:2,deletions:1,changes:3});
 globalThis.fetch=async input=>{const url=new URL(input);if(url.hostname==='brain.invalid')return Response.json(url.pathname.endsWith('/'+id)?task:child);
 if(url.hostname!=='api.github.com')throw Error('fixture-network-denied');const p=url.pathname;
 if(p===`/repos/${repo}/contents/src/late.js`&&url.search==='?ref='+head){
   const bytes=process.env.QA_CLI_FIXTURE_MODE==='corrupted'?Buffer.from(sample.toString().replace('ready','draft')):sample;
   return Response.json({path:'src/late.js',type:'file',encoding:'base64',sha,size:bytes.length,content:bytes.toString('base64')});
 }
 if(p===`/repos/${repo}`)return Response.json({full_name:repo,default_branch:'main'});
 if(p===`/repos/${repo}/git/ref/heads/main`)return Response.json({ref:'refs/heads/main',object:{type:'commit',sha:base}});
 if(p===`/repos/${repo}/pulls/${pr}`)return Response.json({number:pr,draft:false,state:'open',merged:false,changed_files:count,base:{sha:base,ref:'main',repo:{full_name:repo}},head:{sha:head,ref:'cp-test',repo:{full_name:repo}}});
 if(p===`/repos/${repo}/pulls/${pr}/files`){const page=Number(url.searchParams.get('page')||1),per=Number(url.searchParams.get('per_page')||30);pages.push(page);if(process.env.QA_CLI_FIXTURE_MODE==='count-drift')count=100;return Response.json(files.slice((page-1)*per,page*per));}
 throw Error('unexpected-fixture-request');};
 fs.mkdirSync(work+'/fixture',{recursive:true,mode:0o700});const f=(name,data)=>{const p=work+'/fixture/'+name;fs.writeFileSync(p,data,{mode:0o600});return p};
 f('review.pem','fixture-no-key');
 const profile=f('profile.json',JSON.stringify({brain_url:'http://brain.invalid',brain_token_file:f('brain','fixture'),github_token_file:f('github','fixture'),actor:'fixture'}));
 f('pin.json',JSON.stringify(pin));process.on('exit',()=>process.stdout.write('PAGES:'+JSON.stringify(pages)+'\n'));
}
