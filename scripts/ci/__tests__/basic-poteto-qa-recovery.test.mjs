import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPotetoMergeCandidate } from '../poteto-merge-gate.mjs';

const repo = 'perfectuser21/cecelia', number = 41, branch = 'cp-original';
const head = 'a'.repeat(40), base = 'b'.repeat(40), changed = 'c'.repeat(40);
const task = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const failed = 'ab1f01f5-b4de-4955-993b-407f95e4a8bf';
const replacement = 'ac1f01f5-b4de-4955-993b-407f95e4a8bf';

function scenario({ workerRunning = false, finalRejection, deadlineMs, rejection, exit = 78, proof = {}, qa = {}, missing = false, late = false, moved = false } = {}) {
  const pull = { number, state: 'open', draft: false,
    head: { sha: head, ref: branch, repo: { full_name: repo } },
    base: { sha: base, ref: 'main', repo: { full_name: repo } } };
  const receipt = { verdict: 'pass', repo, pr: number, head, task_id: task,
    playbook: 'bug-fix', source_revision: '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7' };
  const descriptions = [], recoveryRequests = [], statuses = [], starts = [], polls = [], pins = [];
  let elapsed = 0, exited = false;
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    const path = url.pathname;
    if (url.searchParams.has('failed_qa_run_id')) {
      recoveryRequests.push([path.endsWith('/candidate/independent'), options.method, exited, url.searchParams.get('failed_qa_run_id')]);
    }
    if (path.endsWith('/pulls')) return Response.json([pull]);
    if (path.endsWith('/pulls/' + number)) {
      return Response.json(moved && exited ? { ...pull, base: { ...pull.base, sha: changed } } : pull);
    }
    if (path.endsWith('/statuses/' + head)) {
      descriptions.push(JSON.parse(options.body).description);
      statuses.push(JSON.parse(options.body).state);
      return new Response(null, { status: 201 });
    }
    if (path.endsWith('/candidate')) {
      pins.push(url.searchParams.get('base'));
      return Response.json(url.searchParams.has('base') ? { ...receipt, base } : receipt);
    }
    if (path.endsWith('/independent/start')) {
      pins.push(url.searchParams.get('task_id'));
      starts.push(options.method);
      return Response.json({ run_id: failed, status: 'accepted' }, { status: 202 });
    }
    if (path.endsWith('/independent/inspect')) {
      pins.push(url.searchParams.get('task_id'));
      exited = true;
      return Response.json({ run_id: failed, status: workerRunning ? 'running' : 'exited', exit_code: exit });
    }
    assert.ok(path.endsWith('/candidate/independent'));
    if (exited) polls.push(url.searchParams.get('task_id'));
    if (finalRejection && polls.length === 2) rejection = finalRejection;
    if (!exited || missing || polls.length === 1) {
      return Response.json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED',
        ...(exited && { author_rejection: rejection }) }, { status: 409 });
    }
    if (late) elapsed += 600001;
    return Response.json({ ...receipt, ...proof, independent: { qa_run_id: replacement,
      qa_actor: 'qa-verifier', verdict: 'PASS', head, base, pending_criteria: [], ...qa } });
  };
  const run = () => checkPotetoMergeCandidate({ repo, completedCi: { head, branch }, independent: true,
    launchQa: true, deadlineMs, githubToken: 'fixture', brainToken: 'fixture', now: () => elapsed,
    wait: async ms => { elapsed += ms; }, fetchFn });
  return { run, statuses, starts, polls, pins, descriptions, recoveryRequests };
}

for (const verdict of ['PASS', 'PASS+NOTES']) {
  test('缺例后原检查等待同一任务的新验收 ' + verdict, async () => {
    const { run, statuses, starts, polls, pins } = scenario({ qa: { verdict } });
    assert.equal((await run()).context, 'poteto/independent-e2e-v1');
    assert.deepEqual(starts, ['POST']);
    assert.deepEqual(pins, [base, task, task]);
    assert.deepEqual(polls, [task, task]);
    assert.deepEqual(statuses, ['pending', 'success']);
  });
}

for (const [reason, input] of Object.entries({
  错任务: { proof: { task_id: replacement } }, 错请求: { proof: { pr: number + 1 } },
  错提交: { qa: { head: changed } }, 错基线: { qa: { base: changed } },
  原失败运行: { qa: { qa_run_id: failed } }, 超时返回: { late: true },
  始终未签发: { missing: true }, 基线已移动: { moved: true }, 其他退出码: { exit: 1 },
})) {
  test('独立验收不得放行' + reason, async () => {
    const { run, statuses, starts, polls, pins } = scenario(input);
    await assert.rejects(run(), /POTETO_MERGE_/);
    assert.deepEqual(starts, ['POST']);
    assert.deepEqual(pins, [base, task, task]);
    assert.equal(statuses[0], 'pending');
    assert.ok(['failure', 'error'].includes(statuses.at(-1)));
    if (input.exit) assert.deepEqual(polls, []);
    else assert.ok(polls.length >= 2);
  });
}

for (const [stage, label] of [['review', '复核'], ['registrar', '登记']]) {
  test('当前补件' + label + '拒绝后立即结束等待并报告失败', async () => {
    const { run, statuses, starts, polls, descriptions, recoveryRequests } = scenario({
      missing: true, rejection: { run_id: failed, stage },
    });
    await assert.rejects(run(), /POTETO_MERGE_QA_FAILED/);
    assert.deepEqual(polls, [task]);
    assert.deepEqual(starts, ['POST']);
    assert.deepEqual(recoveryRequests, [[true, 'GET', true, failed]]);
    assert.deepEqual(statuses, ['pending', 'failure']);
    assert.equal(descriptions.at(-1), '独立验收用例' + label + '被拒绝');
  });
}

for (const [stage, category, description] of [
  ['author', 'insufficient_proposals', '独立验收用例生成缺项'],
  ['author', 'invalid_proposal', '独立验收用例格式无效'],
  ['author', 'model_unavailable', '独立验收用例生成模型不可用'],
  ['review', 'model_unavailable', '独立验收用例复核模型不可用'],
  ['author', 'invalid_response', '独立验收用例生成响应无效'],
  ['review', 'invalid_response', '独立验收用例复核响应无效'],
]) {
  test(description + '应立即终止，既不超时也不放行', async () => {
    const { run, statuses, polls, descriptions } = scenario({
      rejection: { run_id: failed, stage, category }, missing: true,
    });
    await assert.rejects(run(), /POTETO_MERGE_QA_FAILED/);
    assert.deepEqual(polls, [task]);
    assert.deepEqual(statuses, ['pending', 'failure']);
    assert.equal(descriptions.at(-1), description);
  });
}

test('旧运行、未知阶段及格式错误的拒绝记录不干扰有效的新签名', async () => {
  for (const rejection of [
    { run_id: failed, stage: 'author', category: 'private' },
    { run_id: failed, stage: 'review', category: 'invalid_proposal' },
    { run_id: failed, stage: 'author', category: 'invalid_proposal', detail: 'private' },
    { run_id: replacement, stage: 'author', category: 'invalid_proposal' },
    { run_id: replacement, stage: 'review' }, { run_id: failed, stage: 'private' },
    { run_id: failed, stage: 'registrar', detail: 'private' }, { stage: 'review' },
  ]) {
    const { run, statuses, polls, descriptions } = scenario({ rejection });
    await run();
    assert.deepEqual(polls, [task, task]);
    assert.deepEqual(statuses, ['pending', 'success']);
    assert.ok(!JSON.stringify(descriptions).includes('private'));
  }
});

test('补件终止时基线已移动，不把旧基线的失败原因写给新候选', async () => {
  const {run,statuses,descriptions,polls}=scenario({moved:true,missing:true,
    rejection:{run_id:failed,stage:'author',category:'insufficient_proposals'}});
  await assert.rejects(run(), /POTETO_MERGE_/);
  assert.deepEqual(polls,[task]);
  assert.deepEqual(statuses,['pending','failure']);
  assert.equal(descriptions.at(-1),'PR 提交已变化');
});

test('补件未签发时不接受非字符串的运行标识', async () => {
  const {run,statuses}=scenario({qa:{qa_run_id:[replacement]}});
  await assert.rejects(run(), /POTETO_MERGE_/);
  assert.ok(!statuses.includes('success'));
});

test('最后一个轮询周期内收到拒绝，预算内读回并报告，不能变成超时', async () => {
  const {run,statuses,descriptions,polls}=scenario({deadlineMs:44000,missing:true,
    finalRejection:{run_id:failed,stage:'review'}});
  await assert.rejects(run(), /POTETO_MERGE_QA_FAILED/);
  assert.deepEqual(polls,[task,task]);
  assert.deepEqual(statuses,['pending','failure']);
  assert.equal(descriptions.at(-1),'独立验收用例复核被拒绝');
});

test('执行器仍在运行时，旧拒绝与提前出现的通过响应均不能决定合并结果',async()=>{
  const {run,descriptions,statuses,polls}=scenario({workerRunning:true,deadlineMs:100000,
    rejection:{run_id:replacement,stage:'review'}});
  await assert.rejects(run(),/POTETO_MERGE_/);
  assert.deepEqual(polls,[task,task]);
  assert.deepEqual(statuses,['pending','error']);
  assert.equal(descriptions.at(-1),'独立验收等待超出总预算');
});
