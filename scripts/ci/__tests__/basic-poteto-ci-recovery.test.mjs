import assert from 'node:assert/strict';
import test from 'node:test';
import { wakeManagedCiRecovery } from '../poteto-ci-recovery.mjs';

const repo = 'perfectuser21/cecelia';
const head = 'a'.repeat(40);
const branch = 'cp-original';
const run = { id: 802, run_attempt: 1, event: 'pull_request', conclusion: 'failure', head_sha: head,
  head_branch: branch, head_repository: { full_name: repo } };
const options = { repo, run, githubToken: 'github-test', brainToken: 'brain-test', wait: async () => {} };
const pull = { number: 17, draft: false, state: 'open', head: { ref: branch, sha: head, repo: { full_name: repo } },
  base: { ref: 'main', repo: { full_name: repo } } };
const receipt = { status: 'launched', run_id: '11111111-1111-4111-8111-111111111111', repo, pr: 17, head };

test('原 Worker 仍活跃就只等待，收到原 PR 和 HEAD 的受管续跑后才通过', async () => {
  const bodies = [];
  const fetchFn = async (raw, request) => {
    const url = new URL(raw);
    if (url.hostname === 'api.github.com') {
      assert.equal(request.headers.authorization, 'Bearer github-test');
      assert.equal(url.searchParams.get('head'), 'perfectuser21:cp-original');
      return Response.json([pull]);
    }
    assert.equal(url.pathname, '/api/brain/internal/coding-merge/recover-ci');
    assert.equal(request.headers['X-Internal-Token'], 'brain-test');
    bodies.push(JSON.parse(request.body));
    if (bodies.length === 1) throw Error('connection lost after reservation');
    if (bodies.length === 2) return new Response('{', { status: 202 });
    if (bodies.length === 3) return Response.json({ code: 'MANAGED_CI_RECOVERY_UNAVAILABLE' }, { status: 503 });
    return bodies.length === 4 ? Response.json({ code: 'MANAGED_CI_RECOVERY_OLD_RUN_UNCONFIRMED' }, { status: 409 })
      : Response.json(receipt, { status: 202 });
  };
  assert.deepEqual(await wakeManagedCiRecovery({ ...options, fetchFn }), receipt);
  assert.deepEqual(bodies, Array(5).fill({ repo, pr: 17, head, run: 802, attempt: 1 }));
});

test('旧提交或无法唯一定位原 PR 时不访问 Brain', async () => {
  for (const pulls of [[], [pull, pull], [{ ...pull, head: { ...pull.head, sha: '0'.repeat(40) } }]]) {
    let calls = 0;
    const fetchFn = async () => { calls += 1; return Response.json(pulls); };
    assert.deepEqual(await wakeManagedCiRecovery({ ...options, fetchFn }), { outcome: 'no_current_candidate' });
    assert.equal(calls, 1);
  }
});

test('原 Worker 始终无法确认时，有限重试结束并让 Actions 标记失败', async () => {
  let calls = 0;
  const fetchFn = async raw => {
    if (new URL(raw).hostname === 'api.github.com') return Response.json([pull]);
    calls++;
    return Response.json({ code: 'MANAGED_CI_RECOVERY_OLD_RUN_UNCONFIRMED' }, { status: 409 });
  };
  await assert.rejects(wakeManagedCiRecovery({ ...options, fetchFn }), /POTETO_CI_RECOVERY_DEADLINE/);
  assert.equal(calls, 12);
});
