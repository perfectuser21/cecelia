import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { fixture, hash, native } from './qa-authored-delivery-fixture.js';
import author from './qa-author-contract.cjs';
import { compareCli } from './poteto-qa-direct-tool.mjs';
import { issuePotetoQa, liveQaStageContext } from './poteto-qa-issuer.mjs';
import { reviewQaStage } from './poteto-qa-stage-review.mjs';
import { readStageReview } from './poteto-qa-stage-store.mjs';
import { readIndependentE2E, verifyIndependentE2EClaims } from '../../src/lib/poteto-independent-e2e.js';
import { verifyTaskCompletionPr } from '../../src/lib/task-completion-pr.js';

const criterion = '先提交失败回归，CI及独立验证、主线读回。不改客户数据，不外发。';
const plan = { criterion, before: '先提交失败回归，CI及独立验证、。不改客户数据，不外发。', after: '主线读回' };
afterEach(() => vi.unstubAllEnvs());

async function setup(mixed = true, first) {
  const { task, options, keys, reviewKeys, pull } = fixture({ headed: true, workspace: true, noPending: true });
  const { result } = task;
  delete result.coding_pathway_qa_failure;
  const { acceptance } = result.coding_pathway_selection;
  const stage = result.coding_pathway_stage_verification;
  if (first) stage.evidence[0].criterion = acceptance[0] = first;
  if (mixed) {
    acceptance.push(criterion);
    stage.pending_criteria.push(criterion);
  }
  const { repo, pr, base, head } = pull;
  const pin = { repo, pr, base, head, task_id: task.id, run_id: randomUUID(), development_run_id: null,
    criteria_sha256: author.criteriaDigest(acceptance) };
  const context = liveQaStageContext(task, pin, pull);
  let review = null;
  if (mixed) await reviewQaStage(context, {
    reviewer: 'qa', reviewKey: reviewKeys.privateKey, intent: result.coding_pathway_selection.intent,
    readCase: () => null, registerStage: envelope => {
      review = readStageReview(envelope, { ...context, publicKey: reviewKeys.publicKey });
      return review;
    },
    runJudge: async prompt => ({ stdin_sha256: hash(prompt), stdout: native({
      pending_criteria: ['主线读回'], input_sha256: JSON.parse(prompt).input_sha256 }) }),
  });
  const runs = [];
  const runSession = vi.fn(async request => {
    const args = { entry: 'cli.mjs', args: ['show'], stdin: '输入' };
    const pair = await compareCli(request, args, async ({ revision }) => {
      runs.push(revision);
      return { code: 0, stdout: revision === head ? 'ready' : 'draft', stderr: '' };
    });
    const receipt = JSON.stringify(pair);
    const call = { id: '1', type: 'mcp_tool_call', server: 'direct', tool: 'compare_cli', arguments: args };
    const events = native({ digest: pair.digest, verdict: 'PASS',
      checks: [{ criterion: request.acceptance[0], passed: true, reason: '状态已改变' }] }).split('\n');
    events.splice(2, 0, JSON.stringify({ type: 'item.started', item: call }),
      JSON.stringify({ type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ text: receipt }] } } }));
    return { stdout: events.join('\n'), receipt };
  });
  const host = { ...options.ledger, signingKey: keys.privateKey, runRevision: vi.fn(), writeProof: vi.fn(async () => true),
    readStageApproval: async () => review, directCli: { image: 'sha256:' + 'c'.repeat(64), runSession } };
  const issue = async () => {
    result.independent_e2e = await issuePotetoQa({ pin, qaActor: 'qa', stdin: '{}' }, host);
    return JSON.parse(Buffer.from(result.independent_e2e.body, 'base64url'));
  };
  return { task, result, stage, pin, host, runSession, runs, keys, issue, review };
}

it.each([true, false])('Workspace 逐条执行双版，签名覆盖原文、版本与实际合前检查，混合项=%s', async mixed => {
  const { task, stage, pin, host, runSession, runs, keys, issue, review } = await setup(mixed);
  const claims = await issue();
  expect(host.runRevision).not.toHaveBeenCalled();
  expect(runs).toEqual(mixed ? [pin.base, pin.head, pin.base, pin.head] : [pin.base, pin.head]);
  expect(readIndependentE2E(task, pin, keys.publicKey, stage.pending_criteria)).toMatchObject({
    pending_criteria: stage.pending_criteria, ...(mixed && { mixed_plan: plan, stage_approval_sha256: review.receipt_sha256 }) });
  if (!mixed) return;
  expect(runSession.mock.calls[1][0]).toMatchObject({ acceptance: [plan.before], mixed_plan: plan });
  for (const change of [
    p => { delete p.mixed_plan; }, p => { p.mixed_plan.before = '删减'; },
    p => { p.checks[1].criterion_sha256 = hash(criterion); }, p => { delete p.stage_approval_sha256; },
    p => { p.comparisons[1].head.revision = pin.base; }, p => { p.checks.pop(); },
  ]) {
    const altered = structuredClone(claims);
    change(altered);
    expect(verifyIndependentE2EClaims(task, pin, altered, [criterion])).toBeNull();
  }
});

it.each(['拒绝', '旧整项审批', '审批漂移'])('%s 时禁止签发', async mode => {
  const { result, host, issue, review } = await setup();
  if (mode === '拒绝') result.coding_pathway_qa_failure = { exit_code: 88 };
  if (mode === '旧整项审批') delete review.mixed_plan;
  if (mode === '审批漂移') host.readStageApproval = vi.fn().mockResolvedValueOnce(review)
    .mockResolvedValue({ ...review, receipt_sha256: hash('其他') });
  await expect(issue()).rejects.toThrow();
  expect(host.writeProof).not.toHaveBeenCalled();
});

it('双版签署后仍须 GitHub 主线读回，缺父提交、同树或主线祖先均无法结单', async () => {
  const { task, result, stage, pin, keys, issue, review } = await setup();
  await issue();
  vi.stubEnv('POTETO_INDEPENDENT_E2E_PUBLIC_KEY', keys.publicKey.export({format:'pem',type:'spki'}));
  const { repo, pr, base, head, task_id } = pin;
  const { pr_url } = stage;
  const merge = 'e'.repeat(40), tree = 'f'.repeat(40);
  result.qa_stage_seal = { task_id, repo, pr, base, head, pr_url, signature: result.independent_e2e.signature,
    approval_sha256: review.receipt_sha256, approved_criteria: [criterion] };
  const post = { criterion, ref:'/fixture/audit.json', sha256:hash('读回') };
  result.ship_candidate.evidence.push({ path:post.ref, sha256:post.sha256 });
  result.coding_pathway_verification = { ...stage, verdict:'pass', evidence:[...stage.evidence,post] };
  const readPr = async () => ({ url:pr_url, state:'MERGED', headRefOid:head, headRefName:task.payload.branch,
    baseRefName:'main', isCrossRepository:false, mergeCommit:{oid:merge}, mergedAt:'2026-12-01T01:00:00Z' });
  const data = {
    ['pulls/'+pr]: {number:pr, state:'closed', merged:true, merge_commit_sha:merge,
      base:{ref:'main',repo:{full_name:repo},sha:base}, head:{sha:head}},
    ['commits/'+merge]: {sha:merge, parents:[{sha:base}], commit:{tree:{sha:tree}}},
    ['commits/'+head]: {sha:head, commit:{tree:{sha:tree}}},
    ['compare/'+merge+'...main']: {status:'ahead',merge_base_commit:{sha:merge}},
  };
  const verify = rows => verifyTaskCompletionPr(task, {}, {readPr, workspace:{getMain:async path=>rows[path]}});
  for (const path of Object.keys(data)) await expect(verify({...data,[path]:null})).rejects.toThrow('PR_MERGE_UNVERIFIED');
  await expect(verify(data)).resolves.toMatchObject({stageDeployment:{environment:'main',merge_sha:merge}});
});

it.each([true, false])('看门狗读取签名原始需求，拒绝需求漂移，混合项=%s', async mixed => {
  const { task, result, pin, keys, issue, review } = await setup(mixed);
  task.description = '原始需求';
  for (const row of [result.coding_pathway_selection, result.coding_pathway_stage_verification]) {
    row.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  }
  await issue();
  const { repo, pr, base, head, task_id } = pin;
  if (mixed) result.qa_stage_seal = { task_id, repo, pr, base, head, pr_url: result.ship_candidate.pr_url,
    signature: result.independent_e2e.signature, approval_sha256: review.receipt_sha256, approved_criteria: [criterion] };
  const candidate = await import('../../src/lib/managed-github-candidate.js');
  const verify = vi.spyOn(candidate, mixed ? 'verifyHeadedQaCandidate' : 'verifyGitHubCandidate').mockResolvedValue(true);
  try {
    const { workspaceWatchdogReceipt } = await import('../../src/routes/coding-merge-gate.js');
    const pool = { query: async sql => ({ rows: [Object.fromEntries(sql.split(' FROM ')[0].slice(7)
      .split(', ').map(field => [field,task[field]]))] }) };
    const handler = workspaceWatchdogReceipt({ pool, independentPublicKey: keys.publicKey });
    const read = () => handler({ params: {taskId:task_id}, query: {pr:String(pr),base,head} },
      { set() {}, status() { return this; }, json: body => body });
    await expect(read()).resolves.toMatchObject({verdict:'PASS',task_id});
    task.description = '需求已变';
    await expect(read()).resolves.toMatchObject({code:'CODING_MERGE_INDEPENDENT_UNVERIFIED'});
  } finally { verify.mockRestore(); }
});

it('原单 78 与作者子单 85 拒绝可读回，不能再实跑或签发', async () => {
  const { readAuthorRejection } = await import('../../src/lib/registered-qa-author.js');
  const { task, child, pin: authorPin, keys, options } = fixture({ headed:true, workspace:true, noPending:true });
  const failure = task.result.coding_pathway_qa_failure;
  expect(failure.exit_code).toBe(78);
  child.status = 'failed';
  child.result = { actor:author.OWNER, evidence:{ worker_receipt:{ ...authorPin, status:'exited',
    schema_version:'fleet-coding-qa-inspect/v1', signal:null, exit_code:85,
    author_outcome:{stage:'author',category:'insufficient_proposals'} } } };
  const snapshot = structuredClone({ task, child });
  const rejection = () => readAuthorRejection({query:async()=>({rows:[child]})}, task, failure.base, failure.run_id);
  await expect(rejection()).resolves.toEqual({run_id:failure.run_id,stage:'author',category:'insufficient_proposals'});
  const pin = { ...authorPin, phase:undefined, run_id:randomUUID() };
  const writeProof = vi.fn(), runSession = vi.fn();
  await expect(issuePotetoQa({ pin, qaActor:'qa', stdin:'{}' }, { ...options.ledger,
    writeProof, signingKey:keys.privateKey, runRevision:vi.fn(), directCli:{runSession} })).rejects.toThrow();
  expect(runSession).not.toHaveBeenCalled();
  expect(writeProof).not.toHaveBeenCalled();
  expect({ task, child }).toEqual(snapshot);
  await expect(rejection()).resolves.toMatchObject({category:'insufficient_proposals'});
});

it.each(['Workspace 开发入口继续保留已登记候选的 L3 后独立验收说明和原任务回执查询。',
  '独立验收：README.md 新增可见标题「开发入口」'])('受保护判据继续使用受保护探针 %s', async first => {
  const { pin, issue, host, runSession } = await setup(false, first);
  await expect(issue()).rejects.toThrow('direct_scope_invalid');
  expect(runSession).not.toHaveBeenCalled();
  host.selectDirectCli = (_pending, _plan, workspace) => workspace ? host.directCli : undefined;
  host.runRevision.mockRejectedValue(Error('受保护探针已接管'));
  await expect(issuePotetoQa({pin,qaActor:'qa',stdin:'{}'}, host)).rejects.toThrow('受保护探针已接管');
  expect(host.runRevision).toHaveBeenCalled();
  expect(host.writeProof).not.toHaveBeenCalled();
});
