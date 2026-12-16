import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPotetoMergeCandidate } from '../poteto-merge-gate.mjs';

const repo = 'perfectuser21/cecelia', number = 41, branch = 'cp-original';
const head = 'a'.repeat(40), base = 'b'.repeat(40), changed = 'c'.repeat(40);
const task = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const failed = 'ab1f01f5-b4de-4955-993b-407f95e4a8bf';
const replacement = 'ac1f01f5-b4de-4955-993b-407f95e4a8bf';

function scenario({ exit = 78, proof = {}, qa = {}, missing = false, late = false, moved = false } = {}) {
  const pull = { number, state: 'open', draft: false,
    head: { sha: head, ref: branch, repo: { full_name: repo } },
    base: { sha: base, ref: 'main', repo: { full_name: repo } } };
  const receipt = { verdict: 'pass', repo, pr: number, head, task_id: task,
    playbook: 'bug-fix', source_revision: '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7' };
  const statuses = [], starts = [], polls = [], pins = [];
  let elapsed = 0, exited = false;
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    const path = url.pathname;
    if (path.endsWith('/pulls')) return Response.json([pull]);
    if (path.endsWith('/pulls/' + number)) {
      return Response.json(moved && exited ? { ...pull, base: { ...pull.base, sha: changed } } : pull);
    }
    if (path.endsWith('/statuses/' + head)) {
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
      return Response.json({ run_id: failed, status: 'exited', exit_code: exit });
    }
    assert.ok(path.endsWith('/candidate/independent'));
    if (exited) polls.push(url.searchParams.get('task_id'));
    if (!exited || missing || polls.length === 1) {
      return Response.json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' }, { status: 409 });
    }
    if (late) elapsed += 600001;
    return Response.json({ ...receipt, ...proof, independent: { qa_run_id: replacement,
      qa_actor: 'qa-verifier', verdict: 'PASS', head, base, pending_criteria: [], ...qa } });
  };
  const run = () => checkPotetoMergeCandidate({ repo, completedCi: { head, branch }, independent: true,
    launchQa: true, githubToken: 'fixture', brainToken: 'fixture', now: () => elapsed,
    wait: async ms => { elapsed += ms; }, fetchFn });
  return { run, statuses, starts, polls, pins };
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
