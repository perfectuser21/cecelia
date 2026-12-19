const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');

(async () => {
  const load = path => import(pathToFileURL(process.cwd() + '/packages/brain/' + path));
  const { codingStageReceipt } = await load('src/routes/__tests__/helpers/coding-pathway-receipt.js');
  const { authorMissingCases, authorFailureExitCode } = await load('scripts/fleet-worker/poteto-qa-author.mjs');
  const { createPotetoQaLedger } = await load('scripts/fleet-worker/poteto-qa-ledger.mjs');
  const author = (await load('scripts/fleet-worker/qa-author-contract.cjs')).default;
  const id = randomUUID(), base = 'b'.repeat(40), branch = 'cp-pagination';
  const result = codingStageReceipt(id);
  const { repo, actor, head_sha: head, pr_number: pr } = result.ship_candidate;
  const task = {id, result, claimed_by:actor, task_type:'dev', executor_kind:'headed-session', status:'in_progress',
    payload:{work_kind:'coding_mutation',headed_manual:'true',repo:'cecelia',branch,base_sha:base,routing_receipt_id:randomUUID()}};
  result.coding_pathway_qa_failure = {code:'CODING_MERGE_INDEPENDENT_CASE_MISSING', exit_code:78,
    repo, pr, base, head, development_run_id:null, run_id:randomUUID(),
    criteria_sha256:author.criteriaDigest(result.coding_pathway_selection.acceptance)};
  const binding = author.authorBinding(task);
  const child = {id:binding.author_task_id, parent_task_id:id, claimed_by:author.OWNER, status:'in_progress',
    task_type:'codex_test_gen', executor_kind:'external-worker', payload:{registered_qa_author:binding}};
  const {criteria,...wire} = binding;
  const pin = {...wire, phase:'case-author', run_id:author.authorRunId(task,binding,0)};
  const pull = {repo,pr,base,head,head_ref:branch,base_ref:'refs/heads/main',changed_files:101,state:'OPEN',merged:false};
  const late = {filename:'src/late.js',patch:'export const state = "ready";'};
  const first = Array.from({length:100},(_,i)=>({filename:'docs/'+i+'.md',patch:'doc'}));
  for (const complete of [true,false]) {
    const files = complete ? [...first,late] : first;
    const prompts = [], pages = [];
    let registrations = 0;
    const {readGitHub} = createPotetoQaLedger({brainUrl:'http://x.invalid',brainToken:'x',githubToken:'x',
      fetchFn: async url => {
        const page = Number(url.searchParams.get('page')||1), size = Number(url.searchParams.get('per_page'));
        pages.push(page);
        return Response.json(files.slice((page-1)*size,page*size));
      }});
    const ledger = {readGitHub, readTask:async key=>key===id?task:child, readPullRequest:async()=>pull};
    const stop = Error('prompt recorded');
    await assert.rejects(authorMissingCases(pin,{ledger,reviewKey:{asymmetricKeyType:'ed25519'},
      lookupRepo:()=>({repo,image:'sha256:'+'c'.repeat(64)}), readCase:()=>null,
      runJudge:async input=>{prompts.push(JSON.parse(input));throw stop;},
      register:async()=>{registrations++;}}), e=>complete ? e===stop : authorFailureExitCode(e)===82);
    assert.equal(registrations,0);
    assert.equal(prompts.length,complete?1:0);
    if (complete) assert.equal(prompts[0].changes.find(x=>x.path===late.filename)?.patch,late.patch);
    assert.deepEqual(pages,[1,2]);
  }
  console.log('pass');
})().catch(error=>{console.error(error); process.exitCode=1;});
