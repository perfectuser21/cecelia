import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPotetoMergeCandidate } from '../poteto-merge-gate.mjs';

const repo = 'perfectuser21/cecelia', number = 41, head = 'a'.repeat(40), newHead = 'b'.repeat(40);
const base = 'd'.repeat(40), newBase = 'e'.repeat(40);
const id = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const githubToken = 'example-github-fixture', brainToken = 'example-brain-fixture';

function fixture({ next = head, proofHead = head, gate = 200, headRepo = repo,
  independent = false, f1 = false, nextBase = base, proofBase = base } = {}) {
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
        const firstRead = reads++ === 0;
        return Response.json({ state:'open',number,base:{sha:firstRead?base:nextBase,ref:'main',repo:{full_name:repo}},
          head:{sha:firstRead?head:next,repo:{full_name:headRepo}} });
      }
      assert.equal(url.pathname, `/repos/${repo}/statuses/${head}`);
      const status = JSON.parse(options.body);
      assert.equal(status.context,independent?'poteto/independent-e2e-v1':'poteto/candidate');
      statuses.push(status.state);
      return new Response(null,{status:201});
    }
    assert.equal(url.origin,'http://100.79.41.61:5221');
    assert.equal(url.pathname,`/api/brain/internal/coding-merge/candidate${independent?'/independent':''}`);
    assert.equal(options.headers['X-Internal-Token'],brainToken);
    assert.equal(options.headers.authorization,undefined);
    assert.deepEqual(Object.fromEntries(url.searchParams),{repo,pr:String(number),head,base});
    return Response.json({verdict:'pass',repo,pr:number,head:proofHead,
      task_id:id,playbook:'bug-fix',source_revision:'c'.repeat(40),
      ...((independent||f1)?{independent:{qa_run_id:id,verdict:'PASS',base:proofBase,head:proofHead}}:{}),
      ...(f1?{f1_required:true}:{})},{status:gate});
  };
  return {requests,statuses,run:()=>checkPotetoMergeCandidate({repo,number,githubToken,brainToken,fetchFn,independent})};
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

test('独立核验使用新状态名称，绑定当前真实 base/head', async () => {
  const f = fixture({independent:true});
  assert.deepEqual(await f.run(), {repo,pr:number,head,base,context:'poteto/independent-e2e-v1'});
  assert.deepEqual(f.statuses,['pending','success']);
});

test('独立核验拒绝旧基线或 GitHub 二次读回的基线漂移', async () => {
  for (const [options, last] of [[{proofBase:newBase},'error'],[{nextBase:newBase},'failure']]) {
    const f = fixture({independent:true,...options});
    await assert.rejects(f.run(),/POTETO_MERGE_CANDIDATE_UNVERIFIED/);
    assert.deepEqual(f.statuses,['pending',last]);
  }
});

test('必需状态对 F1 也拒绝旧基线和再次读回的 base 漂移',async()=>{
 for(const options of [{proofBase:newBase},{nextBase:newBase}]){
  const f=fixture({f1:true,...options});
  await assert.rejects(f.run(),/POTETO_MERGE_CANDIDATE_UNVERIFIED/);
 }
});

test('必需状态遇到服务端 F1 缺证时自动启动并读回同一 QA 后重验',async()=>{
 const seen=[];let signed=false;
 const fetchFn=async(raw,options)=>{
  const url=new URL(raw);
  if(url.hostname==='api.github.com'){
   if(url.pathname.includes('/pulls/'))return Response.json({number,state:'open',base:{ref:'main',sha:base,repo:{full_name:repo}},head:{sha:head,repo:{full_name:repo}}});
   return new Response(null,{status:201});
  }
  const suffix=url.pathname.split('/').at(-1);seen.push(suffix);
  if(suffix==='start')return Response.json({status:'accepted',run_id:id},{status:202});
  if(suffix==='inspect'){signed=true;return Response.json({status:'exited',exit_code:0,run_id:id});}
  return signed?Response.json({verdict:'pass',repo,pr:number,head,task_id:id,playbook:'bug-fix',source_revision:'c'.repeat(40),f1_required:true,independent:{base,head,qa_run_id:id,verdict:'PASS'}})
   :Response.json({verdict:'blocked',f1_required:true},{status:409});
 };
 await checkPotetoMergeCandidate({repo,number,githubToken,brainToken,fetchFn,wait:async()=>{}});
 assert.deepEqual(seen,['candidate','start','inspect','candidate']);
});

test('影子检查启动一次、轮询同一持久运行、读回签名凭证后才通过', async () => {
  const f = fixture({ independent: true });
  const seen = [];
  let signed = false;
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    if (url.hostname === 'api.github.com') {
      if (url.pathname.includes('/pulls/')) return Response.json({ number, state: 'open',
        base: { ref: 'main', sha: base, repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } });
      f.statuses.push(JSON.parse(options.body).state);
      return new Response(null, { status: 201 });
    }
    const suffix = url.pathname.split('/').at(-1);
    seen.push(suffix);
    if (suffix === 'start') return Response.json({ status: 'already_accepted', run_id: id }, { status: 202 });
    if (suffix === 'inspect') {
      const wasRunning = !signed;
      signed = true;
      return Response.json({ status: wasRunning ? 'running' : 'exited', exit_code: 0, run_id: id });
    }
    return signed ? Response.json({ verdict: 'pass', repo, pr: number, head, task_id: id, playbook: 'feature',
      source_revision: 'c'.repeat(40), independent: { base, head, qa_run_id: id, verdict: 'PASS' } }) : new Response(null, { status: 409 });
  };
  await checkPotetoMergeCandidate({ repo, number, githubToken, brainToken, fetchFn, independent: true, launchQa: true, wait: async () => {} });
  assert.deepEqual(seen, ['independent', 'start', 'inspect', 'inspect', 'independent']);
  assert.deepEqual(f.statuses, ['pending', 'success']);
});
