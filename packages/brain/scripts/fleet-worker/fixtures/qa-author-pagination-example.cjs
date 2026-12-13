const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {pathToFileURL} = require('node:url');
// 仅隔离与分页无关的 marked 导入；若实际调用该桩，测试立即报错。
const loader = `export async function resolve(s,c,n){if(s==='marked')return {url:'data:text/javascript,export const marked=new Proxy({},%7Bget()%7Bthrow Error(%22unexpected marked use%22)%7D%7D)',shortCircuit:true};return n(s,c)}`;
require('node:module').register('data:text/javascript,'+encodeURIComponent(loader),pathToFileURL(process.cwd()+'/'));
(async () => {
 const root=process.cwd()+'/packages/brain/';
 const load=p=>import(pathToFileURL(root+p));
 const {authorMissingCases}=await load('scripts/fleet-worker/poteto-qa-author.mjs');
 const {createPotetoQaLedger}=await load('scripts/fleet-worker/poteto-qa-ledger.mjs');
 const author=(await load('scripts/fleet-worker/qa-author-contract.cjs')).default;
 const id=randomUUID(), dev=randomUUID(), repo='perfectuser21/zenithjoy-skills', base='b'.repeat(40);
 const criterion='state ready', actor='headed:developer', pr=41, head='a'.repeat(40);
 const pr_url=`https://github.com/${repo}/pull/${pr}`;
 const evidence=[{criterion,ref:'/x',sha256:'b'.repeat(64)}];
 const selection={source_revision:head,playbook:'bug-fix',intent:'fix',actor,acceptance:[criterion]};
 const proof={source_revision:head,playbook:'bug-fix',task_id:id,verdict:'pass',evidence};
 const result={coding_pathway_selection:selection,
  ship_candidate:{schema_version:1,task_id:id,stage:'candidate',actor,repo,pr_number:pr,pr_url,head_sha:head,pr_state:'OPEN',merged:false,evidence:evidence.map(x=>({path:x.ref,sha256:x.sha256}))},
  coding_pathway_stage_verification:{...proof,actor,pr_url,head_sha:head,stage:'candidate',verdict:'recorded',evidence,pending_criteria:[]}};
 const task={id,task_type:'codex_dev',status:'in_progress',executor_kind:'external-worker',claimed_by:actor,result,payload:{registered_coding:true,work_kind:'coding_mutation',base_repo:repo,repo:'zenithjoy-skills',base_sha:base,base_ref:'refs/heads/main',mode:'headless',current_run_id:dev}};
 result.coding_pathway_qa_failure={code:'CODING_MERGE_INDEPENDENT_CASE_MISSING',exit_code:78,repo,pr,base,head,development_run_id:dev,run_id:randomUUID(),criteria_sha256:author.criteriaDigest(selection.acceptance)};
 const binding=author.authorBinding(task);
 const child={id:binding.author_task_id,parent_task_id:id,status:'in_progress',executor_kind:'external-worker',task_type:'codex_test_gen',claimed_by:author.OWNER,payload:{registered_qa_author:binding}};
 const pull={repo,pr,base,head,changed_files:101,state:'OPEN',merged:false,base_ref:'refs/heads/main'};
 const {criteria,...wire}=binding;
 const pin={...wire,phase:'case-author',run_id:author.authorRunId(task,binding,0)};
 const files=[...Array.from({length:100},(_,i)=>({filename:`docs/${i}.md`,patch:'doc'})),{filename:'src/late.js',patch:'export const state = "ready";'}];
 const prompts=[];
 const real=createPotetoQaLedger({brainUrl:'http://x.invalid',brainToken:'x',githubToken:'x',fetchFn:async url=>{
  const page=Number(url.searchParams.get('page')||1), per=Number(url.searchParams.get('per_page')||30);
  return Response.json(files.slice((page-1)*per,page*per));
 }});
 const ledger={readTask:async key=>structuredClone(key===id?task:child),readPullRequest:async()=>structuredClone(pull),readGitHub:real.readGitHub};
 const options={ledger,reviewKey:{asymmetricKeyType:'ed25519'},afterMerge:[],readCase:()=>null,lookupRepo:()=>({repo,image:'sha256:'+'c'.repeat(64)}),runJudge:async prompt=>{prompts.push(JSON.parse(prompt)); throw Error('model_stop');},register:async()=>{throw Error('unexpected');}};
 let reason; try {await authorMissingCases(pin,options)} catch(e) {reason=e.message}
 assert.equal(reason,'model_stop');
 assert(prompts[0].changes.some(c=>c.path==='src/late.js' && c.patch.includes('state = "ready"')),'late source missing');
 console.log('pass');
})().catch(error=>{console.error(error);process.exitCode=1});
