import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPotetoMergeCandidate } from '../poteto-merge-gate.mjs';

const repo = 'perfectuser21/cecelia', number = 41, head = 'a'.repeat(40), newHead = 'b'.repeat(40);
const base = 'd'.repeat(40), newBase = 'e'.repeat(40);
const id = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const githubToken = 'example-github-fixture', brainToken = 'example-brain-fixture';

function fixture({ next = head, proofHead = head, gate = 200, headRepo = repo, draft = false, nextDraft = draft, branch = 'cp-original',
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
        return Response.json({ state:'open',number,draft:firstRead?draft:nextDraft,base:{sha:firstRead?base:nextBase,ref:'main',repo:{full_name:repo}},
          head:{sha:firstRead?head:next,ref:branch,repo:{full_name:headRepo}} });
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
      ...(f1?{f1_required:true}:{}),...((independent||f1)?{independent:{qa_run_id:id,verdict:'PASS',base:proofBase,head:proofHead}}:{})},{status:gate});
  };
  return {requests,statuses,fetchFn,run:()=>checkPotetoMergeCandidate({repo,number,githubToken,brainToken,fetchFn,independent})};
}

test('用现役 Brain 读回准入凭证，再读 GitHub 后才签当前提交', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), {repo,pr:number,head,context:'poteto/candidate'});
  assert.deepEqual(f.statuses,['pending','success']);
  assert.equal(f.requests.filter(({url})=>url.pathname.includes('/pulls/')).length,2);
});

test('Toonflow 通过 master 和当前基线向 Brain 申请候选准入', async () => {
  const toonflow = 'perfectuser21/zenithjoy-toonflow', statuses = [];
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    if (url.pathname.includes('/statuses/')) {
      statuses.push(JSON.parse(options.body).state);
      return new Response(null, { status: 201 });
    }
    if (url.hostname === 'api.github.com') {
      return Response.json({ number, state: 'open', draft: false,
        base: { ref: 'master', sha: base, repo: { full_name: toonflow } },
        head: { sha: head, repo: { full_name: toonflow } } });
    }
    assert.equal(url.searchParams.get('base'), base);
    return Response.json({ verdict: 'pass', repo: toonflow, pr: number, head, base,
      task_id: id, playbook: 'feature', source_revision: 'f'.repeat(40) });
  };
  await checkPotetoMergeCandidate({ repo: toonflow, number, githubToken, brainToken, fetchFn });
  assert.deepEqual(statuses, ['pending', 'success']);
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

test('草稿 PR 不访问 Brain、不写提交状态', async () => {
  const f = fixture({draft:true, independent:true});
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

function admission(url) {
  assert.equal(url.searchParams.get('base'), base);
  return Response.json({ verdict: 'pass', repo, pr: number, head, base, task_id: id,
    playbook: 'feature', source_revision: 'c'.repeat(40) });
}

test('显式复查只对启动和轮询发送同一个重试标识，读回签名凭证后才通过', async () => {
  const f = fixture({ independent: true });
  const seen = [];
  const retry = '46911779062';
  let signed = false, candidateReads = 0;
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    if (url.hostname === 'api.github.com') {
      if (url.pathname.includes('/pulls/')) return Response.json({ number, state: 'open', draft: false,
        base: { ref: 'main', sha: base, repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } });
      f.statuses.push(JSON.parse(options.body).state);
      return new Response(null, { status: 201 });
    }
    const suffix = url.pathname.split('/').at(-1);
    seen.push(suffix);
    assert.equal(url.searchParams.get('retry'), ['start', 'inspect'].includes(suffix) ? retry : null);
    if (suffix === 'candidate') return admission(url);
    if (suffix === 'start') return Response.json({ status: 'already_accepted', run_id: id }, { status: 202 });
    if (suffix === 'inspect') {
      const wasRunning = !signed;
      signed = true;
      return Response.json({ status: wasRunning ? 'running' : 'exited', exit_code: 0, run_id: id });
    }
    candidateReads += 1;
    if (!signed && candidateReads < 3) return Response.json({ verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_MISSING' }, { status: 409 });
    return signed ? Response.json({ verdict: 'pass', repo, pr: number, head, task_id: id, playbook: 'feature',
      source_revision: 'c'.repeat(40), independent: { base, head, qa_run_id: id, verdict: 'PASS' } })
      : Response.json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' }, { status: 409 });
  };
  await checkPotetoMergeCandidate({ repo, number, githubToken, brainToken, fetchFn, independent: true, launchQa: true, retry, wait: async () => {} });
  assert.deepEqual(seen, ['independent', 'independent', 'independent', 'candidate', 'start', 'inspect', 'inspect', 'independent']);
  assert.deepEqual(f.statuses, ['pending', 'success']);
});

test('独立验收共享总预算，耗尽时给当前 HEAD 写 error 终态', async () => {
  const f = fixture({ independent: true });
  const waits = [];
  const descriptions = [];
  let clock = 1_000;
  let candidateReads = 0;
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    if (url.hostname === 'api.github.com') {
      if (url.pathname.includes('/pulls/')) return Response.json({ number, state: 'open', draft: false,
        base: { ref: 'main', sha: base, repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } });
      assert.equal(url.pathname, `/repos/${repo}/statuses/${head}`);
      const status = JSON.parse(options.body);
      f.statuses.push(status.state);
      descriptions.push(status.description);
      return new Response(null, { status: 201 });
    }
    assert.equal(url.searchParams.has('retry'), false);
    if (url.pathname.endsWith('/candidate')) return admission(url);
    if (url.pathname.endsWith('/start')) return Response.json({ status: 'accepted', run_id: id }, { status: 202 });
    if (url.pathname.endsWith('/inspect')) assert.fail('总预算耗尽后不应继续轮询独立验收');
    candidateReads += 1;
    return Response.json({ verdict: 'blocked', code: candidateReads === 1
      ? 'CODING_MERGE_CANDIDATE_MISSING' : 'CODING_MERGE_INDEPENDENT_UNVERIFIED' }, { status: 409 });
  };
  await assert.rejects(checkPotetoMergeCandidate({
    repo, number, githubToken, brainToken, fetchFn, independent: true, launchQa: true,
    now: () => clock, deadlineMs: 20_000,
    wait: async ms => { waits.push(ms); clock += ms; },
  }), /POTETO_MERGE_CANDIDATE_UNVERIFIED/);
  assert.deepEqual(waits, [15_000]);
  assert.deepEqual(f.statuses, ['pending', 'error']);
  assert.deepEqual(descriptions, ['核验原任务与当前候选提交', '独立验收等待超出总预算']);
});

test('无效重试标识或未开启独立启动时拒绝调用外部服务', async () => {
  const fetchFn = async () => assert.fail('错误的重试参数不应触发外部操作');
  const params = { repo, number, githubToken, brainToken, fetchFn, independent: true, launchQa: true };
  for (const retry of ['', '0', '001', '1/inspect', '9'.repeat(21)]) {
    await assert.rejects(checkPotetoMergeCandidate({ ...params, retry }), /POTETO_MERGE_CONFIG_INVALID/);
  }
  await assert.rejects(checkPotetoMergeCandidate({ ...params, retry: '1', launchQa: false }), /POTETO_MERGE_CONFIG_INVALID/);
});

for (const [exitCode, reason] of [
  [1, '独立验收执行失败（退出码 1）'],
  [78, '独立验收缺少当前提交的用例'],
]) test(`独立验收退出码 ${exitCode} 报告具体失败并保留合并阻断`, async () => {
  const descriptions = [];
  const fetchFn = async (raw, options) => {
    const url = new URL(raw);
    if (url.hostname === 'api.github.com') {
      if (url.pathname.includes('/pulls/')) return Response.json({ number, state: 'open', draft: false,
        base: { ref: 'main', sha: base, repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } });
      const { state, description } = JSON.parse(options.body);
      descriptions.push([state, description]);
      return new Response(null, { status: 201 });
    }
    if (url.pathname.endsWith('/candidate')) return admission(url);
    if (url.pathname.endsWith('/start')) return Response.json({ status: 'accepted', run_id: id }, { status: 202 });
    if (url.pathname.endsWith('/inspect')) return Response.json({ status: 'exited', exit_code: exitCode, run_id: id });
    return Response.json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' }, { status: 409 });
  };
  await assert.rejects(checkPotetoMergeCandidate({
    repo, number, githubToken, brainToken, fetchFn, independent: true, launchQa: true, wait: async () => {},
  }), /POTETO_MERGE_QA_FAILED/);
  assert.deepEqual(descriptions, [
    ['pending', '核验原任务与当前候选提交'],
    ['error', reason],
  ]);
});

function afterCi(independent, options = {}) {
  const f = fixture({ independent, ...options });
  const calls = [];
  const fetchFn = async (raw, request) => {
    const url = new URL(raw);
    if (url.pathname === `/repos/${repo}/pulls`) {
      calls.push(Object.fromEntries(url.searchParams));
      return Response.json([{ number, head: { sha: head, ref: 'cp-original', repo: { full_name: repo } },
        base: { ref: 'main', repo: { full_name: repo } } }]);
    }
    return f.fetchFn(raw, request);
  };
  return { ...f, calls, run: () => checkPotetoMergeCandidate({ repo, githubToken, brainToken, fetchFn, independent,
    completedCi: { head, branch: 'cp-original' } }) };
}

for (const independent of [false, true]) {
  const kind = independent ? '独立验收' : '候选核验';
  test(`常规 CI 完成后继续${kind}同一个 PR 提交`, async () => {
    const f = afterCi(independent);
    assert.equal((await f.run()).pr, number);
    assert.deepEqual(f.calls, [{ state: 'open', base: 'main', head: 'perfectuser21:cp-original', per_page: '2' }]);
    assert.deepEqual(f.statuses, ['pending', 'success']);
  });

  test(`CI 成功时 PR 仍为草稿，不启动${kind}`, async () => {
    const f = afterCi(independent, { draft: true });
    assert.equal(await f.run(), null);
    assert.deepEqual(f.requests.map(r => r.url.pathname), [`/repos/${repo}/pulls/${number}`]);
  });

  test(`${kind}期间 PR 转为草稿，不能签发成功凭证`, async () => {
    const f = afterCi(independent, { nextDraft: true });
    await assert.rejects(f.run(), /POTETO_MERGE_CANDIDATE_UNVERIFIED/);
    assert.deepEqual(f.statuses, ['pending', 'failure']);
  });
}

test('旧 CI 事件不会给更新后的 PR 发凭证或启动独立验收', async () => {
  const f = fixture({ independent: true });
  const fetchFn = async (raw, options) => {
    if (new URL(raw).pathname === `/repos/${repo}/pulls`) {
      return Response.json([{ number, head: { sha: newHead, ref: 'cp-current', repo: { full_name: repo } },
        base: { ref: 'main', repo: { full_name: repo } } }]);
    }
    return f.fetchFn(raw, options);
  };
  const result = await checkPotetoMergeCandidate({ repo, githubToken, brainToken, fetchFn, independent: true,
    completedCi: { head, branch: 'cp-current' } });
  assert.equal(result, null);
  assert.deepEqual(f.requests, []);
});

test('等待并发队列期间 HEAD 变化的显式复查不会核验新提交', async () => {
  const f = fixture({ independent: true });
  const result = await checkPotetoMergeCandidate({ repo, number, githubToken, brainToken, fetchFn: f.fetchFn,
    independent: true, expectedHead: newHead });
  assert.equal(result, null);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.statuses, []);
});

const workspace = 'perfectuser21/zenithjoy-workspace';
const candidateProof = { verdict: 'pass', repo: workspace, pr: number, head, base,
  task_id: id, source_revision: 'c'.repeat(40), playbook: 'bug-fix' };
const blockedCandidate = code => [409, { verdict: 'blocked', code }];

function registeredFixture({ admissions = [], nextBase = base, independentTask = id, independent = true } = {}) {
  const events = [], waits = [];
  let githubReads = 0, preflights = 0, signed = false;
  const fetchFn = async (raw, request) => {
    const url = new URL(raw);
    if (url.hostname === 'api.github.com') {
      assert.equal(request.headers.authorization, 'Bearer ' + githubToken);
      assert.equal(request.headers['X-Internal-Token'], undefined);
      if (url.pathname === '/repos/' + workspace + '/pulls/' + number) {
        events.push('pr');
        return Response.json({ number, state: 'open', draft: false,
          base: { ref: 'main', sha: githubReads++ === 0 ? base : nextBase, repo: { full_name: workspace } },
          head: { sha: head, repo: { full_name: workspace } } });
      }
      assert.equal(url.pathname, '/repos/' + workspace + '/statuses/' + head);
      events.push(JSON.parse(request.body).state);
      return new Response(null, { status: 201 });
    }
    assert.equal(url.origin, 'http://100.79.41.61:5221');
    assert.equal(request.headers['X-Internal-Token'], brainToken);
    assert.equal(request.headers.authorization, undefined);
    const endpoint = url.pathname.replace('/api/brain/internal/coding-merge/candidate', '');
    assert.deepEqual(Object.fromEntries(url.searchParams), { repo: workspace, pr: String(number), head, base,
      ...(endpoint ? { task_id: id } : {}),
    });
    events.push(endpoint || 'candidate');
    if (!endpoint) {
      assert.equal(request.method, 'GET');
      const [status, body] = admissions[preflights++] ?? [200, candidateProof];
      return body === null ? new Response('not JSON', { status }) : Response.json(body, { status });
    }
    if (endpoint === '/independent/start') {
      assert.equal(request.method, 'POST');
      return Response.json({ status: 'accepted', run_id: id }, { status: 202 });
    }
    if (endpoint === '/independent/inspect') {
      assert.equal(request.method, 'GET');
      signed = true;
      return Response.json({ status: 'exited', exit_code: 0, run_id: id });
    }
    assert.equal(endpoint, '/independent');
    return signed ? Response.json({ ...candidateProof, task_id: independentTask,
      independent: { qa_run_id: id, base, head, verdict: 'PASS' },
    }) : Response.json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' }, { status: 409 });
  };
  return {
    events, waits,
    run: overrides => checkPotetoMergeCandidate({
      repo: workspace, number, githubToken, brainToken, fetchFn, independent, launchQa: independent,
      expectedHead: head, expectedBase: base, requireRegisteredCandidate: true,
      wait: async ms => { waits.push(ms); }, ...overrides,
    }),
  };
}

test('Workspace 只读查验中央原单，再写状态和启动验收', async () => {
  const f = registeredFixture({ admissions: [blockedCandidate('CODING_MERGE_CANDIDATE_MISSING')] });
  assert.deepEqual(await f.run(), { repo: workspace, pr: number, head, base, context: 'poteto/independent-e2e-v1' });
  assert.deepEqual(f.events, [
    'pr', 'candidate', 'candidate', 'pending', '/independent', '/independent/start',
    '/independent/inspect', '/independent', 'pr', 'success',
  ]);
  assert.deepEqual(f.waits, [5000, 15000]);
});

test('明确未登记、无凭证或歧义时不发布状态、不启动验收', async () => {
  for (const [code, reads] of [
    ['CODING_MERGE_CANDIDATE_MISSING', 3],
    ['CODING_MERGE_CANDIDATE_UNVERIFIED', 3],
    ['CODING_MERGE_TASK_AMBIGUOUS', 1],
  ]) {
    const f = registeredFixture({ admissions: Array(reads).fill(blockedCandidate(code)) });
    assert.equal(await f.run(), null);
    assert.deepEqual(f.events, ['pr', ...Array(reads).fill('candidate')]);
    assert.deepEqual(f.waits, Array(reads - 1).fill(5000));
  }
});

test('中央准入异常和错绑响应失败且无副作用', async () => {
  for (const response of [
    blockedCandidate('CODING_MERGE_IDENTITY_INVALID'),
    blockedCandidate('CODING_MERGE_BASE_UNVERIFIED'),
    [409, null], [401, { code: 'UNAUTHORIZED' }], [503, { code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' }],
    [200, { ...candidateProof, base: newBase }], [200, { ...candidateProof, base: undefined }],
    [200, { ...candidateProof, head: newHead }], [200, { ...candidateProof, task_id: 'incorrect' }],
    [200, { ...candidateProof, task_id: [id] }], [200, { ...candidateProof, playbook: ['bug-fix'] }],
    [200, { ...candidateProof, pr: number + 1 }], [200, { ...candidateProof, repo }],
  ]) {
    const f = registeredFixture({ admissions: [response] });
    await assert.rejects(f.run(), /POTETO_MERGE_.*(?:UNVERIFIED|UNAVAILABLE)/);
    assert.deepEqual(f.events, ['pr', 'candidate']);
    assert.deepEqual(f.waits, []);
  }
});

test('中央准入等候也计入独立验收预算，耗尽无副作用', async () => {
  const f = registeredFixture({ admissions: [blockedCandidate('CODING_MERGE_CANDIDATE_MISSING')] });
  await assert.rejects(f.run({ now: () => 0, deadlineMs: 4_999 }), /POTETO_MERGE_QA_DEADLINE_EXCEEDED/);
  assert.deepEqual(f.events, ['pr', 'candidate']);
  assert.deepEqual(f.waits, []);
});

test('固定基线不一致时不查中央或写状态，最终读回也须匹配基线', async () => {
  const stale = registeredFixture();
  assert.equal(await stale.run({ expectedBase: newBase }), null);
  assert.deepEqual(stale.events, ['pr']);
  const malformed = registeredFixture();
  await assert.rejects(malformed.run({ expectedBase: '' }), /POTETO_MERGE_CONFIG_INVALID/);
  await assert.rejects(malformed.run({ expectedHead: undefined }), /POTETO_MERGE_CONFIG_INVALID/);
  assert.deepEqual(malformed.events, []);
  const changed = registeredFixture({ nextBase: newBase, independent: false });
  await assert.rejects(changed.run(), /POTETO_MERGE_CANDIDATE_UNVERIFIED/);
  assert.deepEqual(changed.events, ['pr', 'candidate', 'pending', 'candidate', 'pr', 'failure']);
});

test('独立验收不得给准入后换绑的原单发布成功', async () => {
  const f = registeredFixture({ independentTask: '755baf3f-4479-4c93-a998-d6b0294bb650' });
  await assert.rejects(f.run(), /POTETO_MERGE_CANDIDATE_UNVERIFIED/);
  assert.equal(f.events.at(-1), 'error');
  assert.ok(!f.events.includes('success'));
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
   if(url.pathname.includes('/pulls/'))return Response.json({number,state:'open',draft:false,base:{ref:'main',sha:base,repo:{full_name:repo}},head:{sha:head,repo:{full_name:repo}}});
   return new Response(null,{status:201});
  }
  const suffix=url.pathname.split('/').at(-1);seen.push(suffix);
  if(suffix==='start'||suffix==='inspect')assert.equal(url.searchParams.get('task_id'),id);
  if(suffix==='start')return Response.json({status:'accepted',run_id:id},{status:202});
  if(suffix==='inspect'){signed=true;return Response.json({status:'exited',exit_code:0,run_id:id});}
  const candidate={verdict:'pass',repo,pr:number,head,base,task_id:id,playbook:'bug-fix',source_revision:'c'.repeat(40)};
  return signed?Response.json({...candidate,f1_required:true,independent:{base,head,qa_run_id:id,verdict:'PASS'}})
   :Response.json({verdict:'blocked',code:'CODING_MERGE_INDEPENDENT_UNVERIFIED',f1_required:true,candidate},{status:409});
 };
 await checkPotetoMergeCandidate({repo,number,githubToken,brainToken,fetchFn,wait:async()=>{}});
 assert.deepEqual(seen,['candidate','start','inspect','candidate']);
});

test('F1 原单准入不能把缺签名当成通过，缺来源时也不得启动 QA',async()=>{
 for(const broken of ['wrong-head','missing-source','missing-signature','rebound','valid']){
  const seen=[];
  const candidate={verdict:'pass',repo,pr:number,head,base,task_id:id,playbook:'bug-fix',source_revision:'c'.repeat(40)};
  const fetchFn=async(raw,options)=>{
   const url=new URL(raw);
   if(url.hostname==='api.github.com'){
    if(url.pathname.includes('/pulls/'))return Response.json({number,state:'open',draft:false,base:{ref:'main',sha:base,repo:{full_name:repo}},head:{sha:head,repo:{full_name:repo}}});
    seen.push(JSON.parse(options.body).state);return new Response(null,{status:201});
   }
   const suffix=url.pathname.split('/').at(-1);seen.push(suffix);
   if(suffix==='start'||suffix==='inspect')assert.equal(url.searchParams.get('task_id'),id);
   if(suffix==='start')return Response.json({status:'accepted',run_id:id},{status:202});
   if(suffix==='inspect')return Response.json({status:'exited',exit_code:0,run_id:id});
   if(seen.includes('inspect'))return Response.json({...candidate,task_id:broken==='rebound'?'755baf3f-4479-4c93-a998-d6b0294bb650':id,f1_required:true,...(broken==='missing-signature'?{}:{independent:{base,head,qa_run_id:id,verdict:'PASS'}})});
   return Response.json({verdict:'blocked',code:broken==='missing-source'?'F1_AUTHORITY_UNAVAILABLE':'CODING_MERGE_INDEPENDENT_UNVERIFIED',f1_required:true,candidate:{...candidate,head:broken==='wrong-head'?newHead:head}},{status:409});
  };
  const run=checkPotetoMergeCandidate({repo,number,githubToken,brainToken,fetchFn,independent:true,launchQa:true,wait:async()=>{}});
  if(broken==='valid'){await run; assert.equal(seen.at(-1),'success');}
  else {await assert.rejects(run);assert.ok(!seen.includes('success'));}
  assert.equal(seen.includes('start'),!['wrong-head','missing-source'].includes(broken));
 }
});
