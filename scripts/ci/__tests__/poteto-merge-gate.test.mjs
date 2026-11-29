import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkPotetoMergeCandidate } from '../poteto-merge-gate.mjs';

const repo = 'perfectuser21/cecelia', number = 41, head = 'a'.repeat(40), newHead = 'b'.repeat(40);
const id = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const githubToken = 'example-github-fixture', brainToken = 'example-brain-fixture';

function fixture({ next = head, proofHead = head, gate = 200, headRepo = repo } = {}) {
  const requests = [], statuses = [];
  let reads = 0;
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    requests.push({url,options});
    assert.equal(options.redirect, 'error');
    if (url.hostname === 'api.github.com') {
      assert.equal(options.headers.authorization, `Bearer ${githubToken}`);
      assert.equal(options.headers['X-Internal-Token'], undefined);
      if (url.pathname.includes('/pulls/')) {
        assert.equal(url.pathname, `/repos/${repo}/pulls/${number}`);
        return Response.json({ state:'open',number,base:{ref:'main',repo:{full_name:repo}},
          head:{sha:reads++?next:head,repo:{full_name:headRepo}} });
      }
      assert.equal(url.pathname, `/repos/${repo}/statuses/${head}`);
      const status = JSON.parse(options.body);
      assert.equal(status.context,'poteto/candidate');
      statuses.push(status.state);
      return new Response(null,{status:201});
    }
    assert.equal(url.origin,'http://100.79.41.61:5221');
    assert.equal(url.pathname,'/api/brain/internal/coding-merge/candidate');
    assert.equal(options.headers['X-Internal-Token'],brainToken);
    assert.equal(options.headers.authorization,undefined);
    assert.deepEqual(Object.fromEntries(url.searchParams),{repo,pr:String(number),head});
    return Response.json({verdict:'pass',repo,pr:number,head:proofHead,
      task_id:id,playbook:'bug-fix',source_revision:'c'.repeat(40)},{status:gate});
  };
  return {requests,statuses,run:()=>checkPotetoMergeCandidate({repo,number,githubToken,brainToken,fetchFn})};
}

test('用现役 Brain 读回准入凭证，再读 GitHub 后才签当前提交', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), {repo,pr:number,head,context:'poteto/candidate'});
  assert.deepEqual(f.statuses,['pending','success']);
  assert.equal(f.requests.filter(({url})=>url.pathname.includes('/pulls/')).length,2);
});

test('候选提交变化、凭证跑偏或 Brain 不可达时保持合并阻断', async () => {
  for (const [options, last] of [[{next:newHead},'failure'],[{proofHead:newHead},'error'],[{gate:409},'failure'],[{gate:503},'error']]) {
    const f = fixture(options);
    await assert.rejects(f.run(),/POTETO_MERGE_CANDIDATE_UNVERIFIED/);
    assert.deepEqual(f.statuses,['pending',last]);
  }
});

test('非同仓 PR 不访问 Brain、不写提交状态', async () => {
  const f = fixture({headRepo:'external/fixture'});
  await assert.rejects(f.run(),/POTETO_MERGE_PR_INVALID/);
  assert.equal(f.requests.length,1);
  assert.deepEqual(f.statuses,[]);
});

test('可信 Workflow 从 base 检出，仅给验收步骤提供 Brain token', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/poteto-merge-gate.yml',import.meta.url),'utf8');
  const expressions = workflow.split('\n').filter(line=>line.includes('ref: $'));
  assert.deepEqual(expressions.map(line=>line.trim()), ['ref: ${{ github.event.pull_request.base.sha || github.sha }}']);
  assert.match(workflow,/pull_request_target:/);
  assert.match(workflow,/workflow_dispatch.*github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow,/persist-credentials: false/);
  assert.match(workflow,/statuses: write/);
  assert.equal(workflow.match(/secrets\.CECELIA_INTERNAL_TOKEN/g).length,1);
});
