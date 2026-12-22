const assert = require('node:assert/strict');
const { randomUUID, createHash, generateKeyPairSync } = require('node:crypto');
const hash = (x) => createHash('sha256').update(x).digest('hex');
const root = process.cwd() + '/packages/brain/scripts/fleet-worker/';
const contract = require(root + 'qa-author-contract.cjs');
const { codingStageReceipt } = require(
  process.cwd() + '/packages/brain/src/routes/__tests__/helpers/coding-pathway-receipt.js',
);
(async () => {
  const { authorMissingCases } = await import(root + 'poteto-qa-author.mjs');
  const { readReviewedEnvelope, proposedCase } = await import(root + 'poteto-qa-registrar.mjs');
  const id = randomUUID(),
    result = codingStageReceipt(id),
    repo = 'perfectuser21/cecelia',
    base = 'b'.repeat(40);
  const c = result.ship_candidate,
    stage = result.coding_pathway_stage_verification;
  const criterion = '读取配置状态';
  c.repo = repo;
  c.pr_url = stage.pr_url = 'https://github.com/' + repo + '/pull/' + c.pr_number;
  stage.evidence[0].criterion = criterion;
  stage.pending_criteria = [];
  result.coding_pathway_selection.acceptance = [criterion];
  const task = {
    id,
    task_type: 'dev',
    executor_kind: 'headed-session',
    status: 'in_progress',
    claimed_by: c.actor,
    result,
    payload: {
      repo: 'cecelia',
      work_kind: 'coding_mutation',
      headed_manual: 'true',
      routing_receipt_id: randomUUID(),
      base_sha: base,
      branch: 'cp-isolated-check',
    },
  };
  result.coding_pathway_qa_failure = {
    code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING',
    exit_code: 78,
    repo,
    base,
    head: c.head_sha,
    pr: c.pr_number,
    development_run_id: null,
    run_id: randomUUID(),
    criteria_sha256: contract.criteriaDigest([criterion]),
  };
  const binding = contract.authorBinding(task);
  const child = {
    id: binding.author_task_id,
    parent_task_id: id,
    status: 'in_progress',
    claimed_by: contract.OWNER,
    task_type: 'codex_test_gen',
    executor_kind: 'external-worker',
    payload: { registered_qa_author: binding },
  };
  const { criteria, ...wire } = binding;
  const pin = { ...wire, phase: 'case-author', run_id: contract.authorRunId(task, binding, 0) };
  const path = 'tests/gp/state.cjs';
  const source = "require('node:assert/strict').equal(require(process.cwd()+'/config.json').state,'ready');\n";
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  async function run(mode) {
    const body = mode === '截断' ? source.padEnd(20000, ' ') : source;
    const bytes = Buffer.from(body);
    const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    const files = Array.from({length:mode === '截断' ? 8 : 1}, (_,i) => ({
      filename:i ? 'tests/z' + i + '.cjs' : path, patch:'+新增测试', status:'added', sha,
    }));
    const ledger = {
      readTask:k=>k===id ? task : child,
      readPullRequest:()=>({ repo, pr:c.pr_number, base, head:pin.head, changed_files:files.length,
        state:'OPEN', merged:false, base_ref:'refs/heads/main', head_ref:task.payload.branch }),
      readGitHub:url=>{
        if (url.includes('/pulls/')) return files;
        const file = files.find(f=>url.endsWith('/contents/'+f.filename+'?ref='+pin.head));
        assert.ok(file);
        return {type:'file',path:file.filename,sha,encoding:'base64',size:bytes.length,content:bytes.toString('base64')};
      },
    };
    let saved, reviewed = false, offered = false;
    const proposal = {criterion, assertion:{kind:'node_behavior', source}};
    const runJudge = (prompt, instructions, role) => {
      const input = JSON.parse(prompt);
      let answer;
      if (role === 'case-review') {
        reviewed = true;
        assert.deepEqual(input.proposals,[proposal]);
        answer = {approved:true,proposals_sha256:input.proposals_sha256};
      } else {
        const change = input.changes.find(item=>item.path===path);
        assert.equal(change.source_truncated,mode==='截断');
        const ref = {kind:'node_behavior_ref',head:pin.head,path,source_sha256:hash(change.source)};
        offered = input.snapshot_refs?.some(item=>item.path===path);
        if (mode==='未知') ref.path = 'tests/unknown.cjs';
        if (mode==='错误摘要') ref.source_sha256 = hash('错误');
        if (mode==='跨候选') ref.head = base;
        if (mode==='混入源码') ref.source = source;
        answer = {proposals:[{criterion,assertion:ref}]};
      }
      return {stdin_sha256:hash(prompt),stdout:[
        {type:'thread.started',thread_id:randomUUID()},{type:'turn.started'},
        {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}},
        {type:'turn.completed'},
      ].map(item=>JSON.stringify(item)).join('\n')};
    };
    const attempt = authorMissingCases(pin,{
      ledger, runJudge, reviewKey:privateKey, readCase:()=>saved ?? null,
      lookupRepo:()=>({repo,image:'sha256:'+'c'.repeat(64)}),
      register:envelope=>{
        const signed = readReviewedEnvelope(envelope,publicKey);
        assert.deepEqual(signed.proposals,[proposal]);
        saved = proposedCase(signed,signed.proposals[0]).registration;
        return {status:'registered',head:pin.head,author_task_id:pin.author_task_id,
          criteria_sha256:pin.criteria_sha256,registrations:[{criterion,case_id:saved.case_id,case_pin:saved.case_pin}]};
      },
    });
    if (mode==='完整') {
      await assert.doesNotReject(attempt,'完整引用应交复核并登记原文');
      assert.ok(offered && reviewed && saved);
    } else {
      await assert.rejects(attempt,{authorExitCode:92});
      assert.ok(!reviewed && !saved);
      if (mode==='截断') assert.ok(!offered);
    }
  }
  for (const mode of ['完整','未知','错误摘要','跨候选','混入源码','截断']) await run(mode);
})().catch(error=>{
  console.error(error);
  process.exitCode = error.code==='ERR_ASSERTION' ? 1 : 125;
});
