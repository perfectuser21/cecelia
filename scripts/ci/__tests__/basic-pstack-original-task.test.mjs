import { createHash } from 'node:crypto';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { load: parse } = createRequire(import.meta.url)('js-yaml');
import assert from 'node:assert/strict';
import { checkOriginalTask, failOriginalTaskProof } from '../pstack-original-task.mjs';

const repo = 'perfectuser21/cecelia';
const env = {
  PR_NUMBER: '123', GITHUB_RUN_ID: '45', GH_TOKEN: 'github-fixture',
  BRAIN_URL: 'http://brain.invalid:5221', CECELIA_INTERNAL_TOKEN: 'brain-fixture',
};
const head = 'a'.repeat(40), base = 'b'.repeat(40), revision = 'c'.repeat(40), digest = 'd'.repeat(64);
const branch = 'cp-12272239-original', id = '00000000-1111-2222-3333-444444444444';

function fixture() {
  const pull = {
    number: 123, state: 'open', base: { repo: { full_name: repo }, ref: 'main', sha: base },
    head: { repo: { full_name: repo }, ref: branch, sha: head },
  };
  const receipt = {
    verdict: 'pass', repo, pr: 123, head, base, task_id: id, playbook: 'feature', source_revision: revision,
  };
  const report = { verifier: 'independent', head_sha: head, base_sha: base, result: 'PASS', sha256: digest };
  const candidate = {
    schema_version: 1, stage: 'candidate', pr_state: 'OPEN', merged: false, task_id: id, actor: 'owner',
    repo, branch, pr_number: 123, pr_url: 'https://github.com/' + repo + '/pull/123',
    head_sha: head, evidence: [report], dod_evidence: { implemented: digest },
  };
  const selection = {
    playbook: 'feature', source_revision: revision, actor: 'owner', intent: 'test',
    acceptance: ['implemented', 'after merge deployment'],
  };
  const task = {
    id, status: 'in_progress', task_type: 'dev', claimed_by: 'owner', payload: { branch, repo: 'cecelia' },
    result: { coding_pathway_selection: selection, ship_candidate: candidate },
  };
  const statuses = [], waits = [];
  const samples = { pull, receipt, task, candidate, selection, report, statuses, waits };
  let reads = 0;
  async function fetchImpl(url, options) {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (origin === 'https://api.github.com') {
      assert.equal(options.headers.Authorization, 'Bearer github-fixture');
      if (options.method === 'GET') {
        if (pathname === '/repos/' + repo + '/issues/comments/789') return Response.json(samples.comment);
        assert.equal(pathname, '/repos/' + repo + '/pulls/123');
        return Response.json((reads++ && samples.changed) || pull);
      }
      assert.equal(options.method, 'POST');
      assert.equal(pathname, '/repos/' + repo + '/statuses/' + head);
      const body = JSON.parse(options.body);
      assert.equal(body.context, 'P-Stack original task');
      assert.equal(body.target_url, 'https://github.com/' + repo + '/actions/runs/45');
      statuses.push(body.state);
      samples.description = body.description;
      return Response.json({ id: 99 }, { status: 201 });
    }
    assert.equal(origin, env.BRAIN_URL);
    assert.equal(options.headers.Authorization, 'Bearer brain-fixture');
    assert.equal(options.method, 'GET');
    if (pathname === '/api/brain/tasks/' + id) return Response.json(task);
    if (pathname === '/api/brain/internal/coding-merge/candidate/independent') {
      assert.deepEqual(Object.fromEntries(searchParams), { repo, pr: '123', head, base, task_id: id });
      return samples.checked ? Response.json(samples.checked) : new Response(samples.independentConflict, { status: 409 });
    }
    assert.equal(pathname, '/api/brain/internal/coding-merge/candidate');
    assert.deepEqual(Object.fromEntries(searchParams), { repo, pr: '123', head, base });
    if (samples.unavailable) return new Response(null, { status: 503 });
    if (samples.missing) return new Response(samples.conflict, { status: 409 });
    return Response.json(receipt);
  }
  samples.run = (attempts = 1) => checkOriginalTask(env, {
    fetchImpl, attempts, wait: ms => { waits.push(ms); samples.onWait?.(); },
  });
  samples.runUnsigned = () => checkOriginalTask(env, { fetchImpl, attempts: 1, publishSuccess: false });
  samples.runSigned = expectedProof => checkOriginalTask(env, { fetchImpl, attempts: 1, expectedProof });
  return samples;
}

test('同版原单已有独立验证即可通过，允许合并后继续验收部署', async () => {
  const f = fixture();
  f.missing = true;
  f.onWait = () => { f.missing = false; };
  const proof = await f.run(2);
  assert.deepEqual(proof, { number: 123, head, base, branch, status_id: 99 });
  assert.deepEqual(f.waits, [30000]);
  assert.deepEqual(f.statuses, ['pending', 'success']);
});

test('先完成核验并保存回执，再复核同一候选发布成功状态', async () => {
  const f = fixture();
  const proof = await f.runUnsigned();
  assert.deepEqual(proof, { number: 123, head, base, branch });
  assert.deepEqual(f.statuses, ['pending']);
  await assert.rejects(f.runSigned({ ...proof, head: 'e'.repeat(40) }));
  assert.deepEqual(f.statuses, ['pending', 'pending', 'failure']);
  const signed = await f.runSigned(proof);
  assert.equal(signed.status_id, 99);
  assert.deepEqual(f.statuses.slice(-2), ['pending', 'success']);
});

test('Brain 阻塞原因只发布固定文案，不转发响应内容', async () => {
  for (const [code, expected] of [
    ['CODING_MERGE_CANDIDATE_MISSING', /未登记候选/],
    ['CODING_MERGE_GITHUB_MISMATCH', /GitHub.*不一致/],
    ['CODING_MERGE_CANDIDATE_HEAD_MISMATCH', /提交.*不一致/],
    ['F1_CANDIDATE_IMPACT_UNAVAILABLE', /F1 影响范围/],
    ['F1_AUTHORITY_UNAVAILABLE', /F1 权威来源/],
  ]) {
    const f = fixture();
    f.missing = true;
    f.conflict = JSON.stringify({ code, message: 'private-data' });
    await assert.rejects(f.run());
    assert.deepEqual(f.statuses, ['pending', 'failure']);
    assert.match(f.description, expected);
    assert.ok(!f.description.includes('private-data'));
  }
});

test('重试时展示最新的独立验证阻塞，不沿用早先的候选缺失', async () => {
  const f = signedTask();
  f.missing = true;
  f.conflict = JSON.stringify({ code: 'CODING_MERGE_CANDIDATE_MISSING' });
  f.onWait = () => {
    f.missing = false;
    delete f.checked;
    f.independentConflict = JSON.stringify({ code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
  };
  await assert.rejects(f.run(2));
  assert.deepEqual(f.waits, [30000]);
  assert.deepEqual(f.statuses, ['pending', 'failure']);
  assert.match(f.description, /独立验证未通过或缺失/);
});

test('无法识别的响应、非 JSON 和本地不匹配不沿用上轮提示或回显数据', async () => {
  for (const conflict of ['private-data', '{"code":"private-data"}', '{"code":"constructor"}', null]) {
    const f = fixture();
    f.missing = true;
    f.conflict = JSON.stringify({ code: 'CODING_MERGE_CANDIDATE_MISSING' });
    f.onWait = () => {
      f.missing = conflict !== null;
      f.conflict = conflict;
      f.report.result = 'FAIL';
    };
    await assert.rejects(f.run(2));
    assert.deepEqual(f.statuses, ['pending', 'failure']);
    assert.equal(f.description, 'P-Stack 原单或独立验证未通过，请核对当前候选并重试');
  }
});

test('受管任务支持同运行的 PASS+NOTES 和 Brain 已绑定的补充报告', async () => {
  const f = fixture();
  f.task.task_type = 'codex_dev';
  f.task.payload.current_run_id = f.candidate.current_run_id = 'run';
  f.report.result = 'PASS+NOTES';
  f.candidate.dod_evidence.implemented = 'e'.repeat(64);
  f.candidate.dod_report_links = [{
    criterion: 'implemented', original_sha256: 'e'.repeat(64), report_sha256: digest,
    head_sha: head, base_sha: base, verifier: 'independent',
  }];
  await f.run();
  assert.deepEqual(f.statuses, ['pending', 'success']);
  f.candidate.dod_report_links[0].criterion = 'unrelated';
  await assert.rejects(f.run());
  assert.equal(f.statuses.at(-1), 'failure');
});

test('未登记、服务不可用和任务身份或证据不符均不能放行', async () => {
  for (const change of [
    f => { f.missing = true; }, f => { f.unavailable = true; },
    f => { f.receipt.verdict = 'blocked'; }, f => { f.receipt.task_id = '../wrong'; },
    f => { f.receipt.base = head; }, f => { f.receipt.repo = 'different'; },
    f => { f.task.id = 'wrong'; }, f => { f.task.status = 'completed'; },
    f => { f.task.claimed_by = 'other'; }, f => { f.task.payload.delivery_scope = 'pr_only'; },
    f => { f.task.payload.branch = 'other'; }, f => { f.task.payload.current_run_id = 'different'; },
    f => { f.selection.source_revision = head; }, f => { f.selection.actor = 'other'; },
    f => { f.candidate.head_sha = base; }, f => { f.candidate.pr_number = 456; },
    f => { f.candidate.pr_url += '0'; }, f => { f.candidate.task_id = 'wrong'; },
    f => { f.candidate.dod_evidence = { unrelated: digest }; },
    f => { f.report.verifier = 'owner'; }, f => { f.report.result = 'FAIL'; },
    f => { f.report.head_sha = base; }, f => { f.report.base_sha = revision; },
    f => { f.report.sha256 = 'e'.repeat(64); },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run(), undefined, String(change));
    assert.deepEqual(f.statuses, ['pending', 'failure'], String(change));
  }
});

test('拒绝跨仓、关闭或目标分支错误的候选，验收期间改版不会发布成功', async () => {
  for (const change of [
    pr => { pr.head.repo.full_name = 'other/repo'; }, pr => { pr.base.ref = 'other'; },
    pr => { pr.state = 'closed'; }, pr => { pr.head.sha = head.slice(0, 8); },
  ]) {
    const f = fixture();
    change(f.pull);
    await assert.rejects(f.run());
    assert.deepEqual(f.statuses, []);
  }
  for (const side of ['base', 'head']) {
    const f = fixture();
    f.changed = structuredClone(f.pull);
    f.changed[side].sha = revision;
    await assert.rejects(f.run());
    assert.deepEqual(f.statuses, ['pending', 'failure']);
  }
});

test('本仓 PR 有编号即随 CI 自动核验，只执行主干脚本并保留最小权限和手动重核', () => {
  const file = new URL('../../../.github/workflows/pstack-original-task.yml', import.meta.url);
  const workflow = parse(readFileSync(file, 'utf8'));
  assert.deepEqual(workflow.permissions, { contents: 'read', 'pull-requests': 'read', statuses: 'write' });
  assert.deepEqual(Object.keys(workflow.on).sort(), ['workflow_dispatch', 'workflow_run']);
  const source = parse(readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.deepEqual(workflow.on.workflow_run, { workflows: [source.name], types: ['in_progress'] });
  assert.equal(workflow.on.workflow_dispatch.inputs.pr.required, true);
  const job = workflow.jobs.verify;
  assert.equal(job.permissions, undefined);
  assert.equal(job.if.replace(/\s+/g, ' '), [
    "github.repository == 'perfectuser21/cecelia' &&",
    "github.ref == 'refs/heads/main' &&",
    "(github.event_name == 'workflow_dispatch' ||",
    "(github.event_name == 'workflow_run' &&",
    "github.event.workflow_run.event == 'pull_request' &&",
    "github.event.workflow_run.path == '.github/workflows/ci.yml' &&",
    "github.event.workflow_run.head_repository.full_name == github.repository &&",
    "github.event.workflow_run.pull_requests[0].number > 0 &&",
    "github.event.workflow_run.pull_requests[0].base.ref == 'main'))",
  ].join(' '));
  const [checkout, , run, verification, signed, upload] = job.steps;
  assert.equal(run.id, 'pstack');
  assert.equal(verification.uses, 'actions/upload-artifact@v4');
  assert.equal(verification.with['if-no-files-found'], 'error');
  assert.match(verification.with.name, /^pstack-verification-v1-/);
  assert.equal(signed.id, 'signed');
  assert.equal(upload.uses, 'actions/upload-artifact@v4');
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.equal(upload.with.name, 'pstack-proof-v1-pr-${{ steps.signed.outputs.pr }}-head-${{ steps.signed.outputs.head }}-base-${{ steps.signed.outputs.base }}-status-${{ steps.signed.outputs.status_id }}-attempt-${{ github.run_attempt }}');
  assert.match(checkout.uses, /^actions\/checkout@/);
  assert.equal(checkout.with.ref, 'refs/heads/main');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(job.steps.filter(s => s.uses?.startsWith('actions/checkout@')).length, 1);
  assert.deepEqual(job.steps.filter(s => s.run).map(s => s.run), ['node scripts/ci/pstack-original-task.mjs', 'node scripts/ci/pstack-original-task.mjs --success', 'node scripts/ci/pstack-original-task.mjs --failure']);
  assert.equal(workflow.concurrency.group, 'pstack-origin-' + run.env.PR_NUMBER);
  assert.equal(run.env.PR_NUMBER, '${{ github.event.workflow_run.pull_requests[0].number || inputs.pr }}');
});

test('F1 回执允许嵌套基线，拒绝冲突版本和未完成的独立报告', async () => {
  function scoped() {
    const f = fixture();
    delete f.receipt.base;
    f.receipt.independent = { base, head_sha: head, verifier: f.report.verifier, pending_criteria: [] };
    return f;
  }
  const valid = scoped();
  await valid.run();
  assert.deepEqual(valid.statuses, ['pending','success']);
  for (const mutate of [
    f => { f.receipt.base = revision; },
    f => { f.receipt.independent.base = revision; },
    f => { f.receipt.independent.head_sha = revision; },
    f => { f.receipt.independent.verifier = 'owner'; },
    f => { f.receipt.independent.pending_criteria = ['implemented']; },
  ]) {
    const f = scoped();
    mutate(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.statuses, ['pending','failure']);
  }
});

function signedTask(headed = false) {
  const f = fixture();
  f.task.task_type = 'codex_dev';
  f.task.executor_kind = headed ? 'headed-session' : 'external-worker';
  if (!headed) f.task.payload.current_run_id = f.candidate.current_run_id = 'development';
  f.candidate.evidence = [];
  delete f.candidate.dod_evidence;
  f.task.result.independent_e2e = {body:'local-claim', signature:'untrusted'};
  const independent = {base, head, qa_run_id:'qa', qa_actor:'reviewer', verdict:'PASS', pending_criteria:[]};
  f.checked = {...f.receipt, independent};
  delete f.checked.base;
  return f;
}

test('受管和有头签名验证必须读回对应任务同版的 Brain 独立裁定', async () => {
  for (const headed of [true,false]) {
    const f = signedTask(headed);
    await f.run();
    assert.deepEqual(f.statuses, ['pending','success']);
  }
  for (const change of [
    f => { delete f.checked; },
    f => { f.checked.task_id = '00000000-1111-2222-3333-444444444445'; },
    f => { f.checked.independent.base = revision; },
    f => { f.checked.independent.head = revision; },
    f => { f.checked.independent.qa_actor = 'owner'; },
    f => { f.checked.independent.qa_run_id = 'development'; },
    f => { f.checked.independent.verdict = 'FAIL'; },
    f => { f.checked.source_revision = head; },
  ]) {
    const f = signedTask();
    change(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.statuses, ['pending','failure']);
  }
});

test('已冻结的单条报告按原判据和同一版本核对，不接受冲突来源', async () => {
  const f = fixture();
  f.task.executor_kind = 'headed-session';
  f.candidate.dod_evidence.implemented = 'e'.repeat(64);
  f.candidate.dod_report_link = {
    criterion: 'implemented', original_sha256: 'e'.repeat(64), report_sha256: digest,
    verifier: 'independent', base_sha: base, head_sha: head,
  };
  await f.run();
  f.candidate.dod_report_links = [f.candidate.dod_report_link];
  await assert.rejects(f.run());
  delete f.candidate.dod_report_links;
  f.candidate.dod_report_link.base_sha = revision;
  await assert.rejects(f.run());
});

test('按 Brain 的冻结字段读历史原单，原执行者及剧本必须匹配', async () => {
  const legacy = fixture();
  legacy.task.result.coding_pathway_selection = {
    play: 'feature', upstream_sha: revision, dod: legacy.selection.acceptance,
    executor: {actor: 'owner'}, intent: 'test',
  };
  await legacy.run();
  legacy.task.result.coding_pathway_selection.executor.actor = 'other';
  await assert.rejects(legacy.run());

  const f = fixture();
  delete f.selection.actor;
  Object.assign(f.selection, {
    original_executor: 'owner', play: 'feature', upstream_sha: head, playbook_sha256: digest,
  });
  await f.run();
  f.selection.actor = 'other';
  await assert.rejects(f.run());
});

test('只接受原单与同版独立报告一致的发布后只读待验项', async () => {
  function staged() {
    const f = fixture();
    f.task.executor_kind = 'headed-session';
    Object.assign(f.task.payload, { headed_manual: 'true', orchestrator: 'headed-session' });
    const key = '发布后只读核对现役版本';
    f.selection.acceptance[1] = key;
    f.report.after_merge = [key];
    f.report.comment_id = 789;
    const body = 'PASS\n' + JSON.stringify({task_id:id, verifier:f.report.verifier, head_sha:head, base_sha:base, after_merge:[key]}) + '\n原单验收实测报告';
    f.comment = {id:789, issue_url:'https://api.github.com/repos/' + repo + '/issues/123', author_association:'OWNER', body};
    f.report.sha256 = f.candidate.dod_evidence.implemented = createHash('sha256').update(body).digest('hex');
    f.receipt.independent = {base, head_sha:head, verifier:f.report.verifier, pending_criteria:[key]};
    return f;
  }
  const valid = staged();
  await valid.run();
  assert.deepEqual(valid.statuses, ['pending','success']);
  for (const mutate of [
    f => { delete f.report.after_merge; },
    f => { delete f.report.comment_id; },
    f => { f.comment.author_association = 'NONE'; },
    f => { f.comment.issue_url += '4'; },
    f => { f.comment.body += 'edited'; },
    f => {
      f.comment.body = 'PASS\n没有后置项记录';
      f.report.sha256 = f.candidate.dod_evidence.implemented = createHash('sha256').update(f.comment.body).digest('hex');
    },
    f => { f.report.after_merge.push('other'); },
    f => { f.report.base_sha = revision; },
    f => { f.task.executor_kind = 'external-worker'; },
    f => { f.selection.acceptance.push('还没测试'); },
    f => { f.candidate.dod_evidence[f.selection.acceptance[1]] = digest; },
    f => { f.selection.acceptance[1] = f.report.after_merge[0] = f.receipt.independent.pending_criteria[0] = '业务验收'; },
  ]) {
    const f = staged();
    mutate(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.statuses, ['pending','failure']);
  }
});


test('上传回执失败时发布失败状态', async () => {
  const calls=[],proof={number:123,head,base,branch,status_id:99};
  const fetchImpl=async (url,options)=>{calls.push({url:String(url),options});return Response.json({}, {status:201});};
  await failOriginalTaskProof(env,proof,{fetchImpl});
  assert.equal(calls.length,1);
  assert.equal(JSON.parse(calls[0].options.body).state,'failure');
  await assert.rejects(failOriginalTaskProof(env,{...proof,number:124},{fetchImpl}));
  assert.equal(calls.length,1);
});
