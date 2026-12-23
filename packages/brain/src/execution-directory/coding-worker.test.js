import { createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { dispatchCodingLaunch, dispatchCodingQa, inspectCodingLaunch, submitCodingLaunch, toonflowPostMergeRetryIdentity } from './coding-worker.js';
import { directory } from './directory.js';

const require = createRequire(import.meta.url);
const { createFleetWorkerServer } = require('../../scripts/fleet-worker/fleet-worker.cjs');
const token = 'local-coding-transport-fixture-32-chars';
const machine = 'us-mac-m4';
const payload = () => ({
  task_id: randomUUID(), run_id: randomUUID(), request_nonce: randomUUID(), machine_id: machine,
  repo: 'perfectuser21/cecelia', account_id: 'team1', branch: 'cp-coding-fixture',
});

describe('Brain 校验编码启动回执', () => {
  it.each([undefined,'1'.repeat(64)])('真实 QA HTTP 保留可选 authority pin（%s）',async authorityDigest=>{
    const potetoQaRunner={start:vi.fn(async()=>({status:'accepted'}))};
    const server=createFleetWorkerServer({machineId:machine,attemptToken:token,potetoQaRunner});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{
      const identity={task_id:randomUUID(),run_id:randomUUID(),request_nonce:randomUUID(),machine_id:machine,repo:'perfectuser21/cecelia',pr:41,base:'d'.repeat(40),head:'a'.repeat(40),...(authorityDigest===undefined?{}:{authority_digest:authorityDigest})};
      const endpoint=`http://127.0.0.1:${server.address().port}/coding/qa/start`;
      const response=await fetch(endpoint,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(identity)});
      expect(response.status).toBe(202);const envelope=await response.json();
      expect(potetoQaRunner.start).toHaveBeenCalledWith(identity);
      expect(envelope.receipt).toEqual({schema_version:'fleet-coding-qa-start/v1',...identity,status:'accepted'});
      expect(envelope.signature).toBe(createHmac('sha256',token).update(JSON.stringify(envelope.receipt)).digest('hex'));
      const bad=await fetch(endpoint,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({...identity,authority_digest:'malformed'})});
      expect(bad.status).toBe(400);expect(potetoQaRunner.start).toHaveBeenCalledTimes(1);
    }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  });
  it('Cecelia 交互式 PR 缺原路由时首次验收和补件均不得派发', async () => {
    const repo = 'perfectuser21/cecelia';
    const candidate = { repo, pr: 21, base: 'b'.repeat(40), head: 'a'.repeat(40) };
    const task = {
      id: randomUUID(), task_type: 'dev', executor_kind: 'headed-session',
      payload: { repo: 'cecelia', branch: 'cp-qa-head', base_sha: candidate.base, headed_manual: 'true',
        work_kind: 'coding_mutation', routing_receipt_id: randomUUID() },
      result: { ship_candidate: { actor: 'fixture' }, coding_pathway_selection: { acceptance: ['读取结果'] } },
    };
    const start = vi.fn(async () => ({ status: 'accepted' }));
    const server = createFleetWorkerServer({ machineId: machine, attemptToken: token, potetoQaRunner: { start } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const grant = { id: 'qa-grant', state: 'active', surface: 'harness', provider: 'codex',
      account_id: 'team6', profile_id: 'managed-coding', repo_scope: [repo] };
    const node = { id: 'worker-version', canonical_id: machine, state: 'active', machine_status: 'active',
      endpoints: { worker: `http://127.0.0.1:${server.address().port}` }, grants: [grant] };
    const pool = { query: vi.fn(async sql => ({ rows: sql.includes('FROM execution_nodes') ? [node]
      : sql.includes('FROM execution_grants') ? [grant] : [] })) };
    try {
      await directory.withSnapshot({ version: 'fixture', nodes: [node], expiresAt: Date.now() + 30000 }, async () => {
        await expect(dispatchCodingQa({ pool, task, candidate, action: 'start', token }))
          .rejects.toThrow('route_violation');
        await expect(dispatchCodingQa({ pool, task, candidate: { ...candidate, headedCaseRepair: true }, action: 'start', token }))
          .rejects.toThrow('route_violation');
        expect(start).not.toHaveBeenCalled();
      });
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('Workspace 的普通任务只使用独立正式仓库授权', async () => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const task = { id: randomUUID(), payload: { repo, branch: 'cp-workspace-ordinary' } };
    const grant = { id: 'rollout-grant', state: 'active', surface: 'harness', provider: 'codex',
      account_id: 'team6', profile_id: 'managed-coding-workspace', repo_scope: [repo] };
    const node = { id: 'worker-version', canonical_id: machine, state: 'active', machine_status: 'active',
      endpoints: { worker: 'https://worker.fixture' }, grants: [grant] };
    const pool = { query: vi.fn(async sql => ({ rows: sql.includes('FROM execution_nodes') ? [node]
      : sql.includes('FROM execution_grants') ? [grant] : [] })) };
    const beforeStart = vi.fn(async () => { throw Error('fixture-stop-before-worker'); });
    const options = { pool, task, runId: randomUUID(), branch: task.payload.branch, token, beforeStart };
    const withGrant = (authority, fn) => directory.withSnapshot({ version: 'fixture',
      nodes: [{ ...node, grants: [authority] }], expiresAt: Date.now() + 30_000 }, fn);
    await withGrant({ ...grant, profile_id: 'managed-coding', evidence_task_id: task.id }, async () => {
      await expect(dispatchCodingLaunch(options)).rejects.toThrow('execution_coding_worker_unavailable');
    });
    await withGrant(grant, async () => {
      grant.evidence_task_id = randomUUID();
      await expect(dispatchCodingLaunch(options)).rejects.toThrow('workspace_coding_grant_denied');
      grant.evidence_task_id = null;
      await expect(dispatchCodingLaunch({ ...options, branch: 'cp-other-task' })).rejects.toThrow('workspace_coding_branch_mismatch');
      for (const [selection, message] of [
        [{ executor: 'cursor' }, 'poteto_cursor_isolation_unsupported'],
        [{ executor: 'codex', pstack_runtime: 'cursor' }, 'poteto_cursor_isolation_unsupported'],
        [{ pstack_runtime: 'other' }, 'poteto_runtime_not_admitted'],
        [{ pstack_runtime: null }, 'poteto_runtime_not_admitted'],
      ]) {
        const selected = { ...task, payload: { ...task.payload, ...selection } };
        await expect(dispatchCodingLaunch({ ...options, task: selected }))
          .rejects.toMatchObject({ message, dispatchUncertain: false });
      }
      expect(beforeStart).not.toHaveBeenCalled();
      await expect(dispatchCodingLaunch(options)).rejects.toThrow('fixture-stop-before-worker');
      expect(beforeStart).toHaveBeenCalledTimes(1);
    });
  });

  it('Workspace 的验收权限只能启用 QA HTTP 路径，并保持原候选身份', async () => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const candidate = { repo, pr: 12, base: 'b'.repeat(40), head: 'a'.repeat(40) };
    const task = { id: randomUUID(), payload: { base_repo: repo }, result: { ship_candidate: { actor: 'fixture' } } };
    const codingRunner = { start: vi.fn(), inspect: vi.fn() };
    const potetoQaRunner = {
      start: vi.fn(async () => ({ status: 'accepted' })),
      inspect: vi.fn(async () => ({ status: 'exited', exit_code: 0, signal: null })),
    };
    const server = createFleetWorkerServer({ machineId: machine, attemptToken: token, codingRunner, potetoQaRunner });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const grant = { id: 'qa-grant', state: 'active', surface: 'harness', provider: 'codex',
      account_id: 'team6', profile_id: 'managed-coding-qa', repo_scope: [repo] };
    const node = { id: 'worker-version', canonical_id: machine, state: 'active', machine_status: 'active',
      endpoints: { worker: `http://127.0.0.1:${server.address().port}` }, grants: [grant] };
    const pool = { query: vi.fn(async (sql, params) => {
      if (sql.includes('FROM execution_nodes')) return { rows: [node] };
      if (!sql.includes('FROM execution_grants')) return { rows: [] };
      return { rows: params[4] === grant.profile_id && params[5] === repo ? [grant] : [] };
    }) };
    try {
      const wrongAccount = { ...node, grants: [{ ...grant, account_id: 'team5' }] };
      await directory.withSnapshot({ version: 'fixture', nodes: [wrongAccount], expiresAt: Date.now() + 30000 }, async () => {
        await expect(dispatchCodingQa({ pool, task, candidate, action: 'start', token }))
          .rejects.toThrow('execution_coding_worker_unavailable');
        expect(potetoQaRunner.start).not.toHaveBeenCalled();
      });
      await directory.withSnapshot({ version: 'fixture', nodes: [node], expiresAt: Date.now() + 30000 }, async () => {
        const started = await dispatchCodingQa({ pool, task, candidate, action: 'start', token });
        expect(started).toMatchObject({ task_id: task.id, ...candidate, status: 'accepted' });
        const observed = await dispatchCodingQa({ pool, task, candidate, action: 'inspect', token });
        expect(observed).toMatchObject({ task_id: task.id, ...candidate, run_id: started.run_id, status: 'exited' });
        const beforeStart = vi.fn();
        await expect(dispatchCodingLaunch({ pool, task, runId: randomUUID(), branch: 'cp-qa-workspace-test',
          token, beforeStart })).rejects.toThrow('execution_coding_worker_unavailable');
        expect(codingRunner.start).not.toHaveBeenCalled();
        expect(beforeStart).not.toHaveBeenCalled();
        expect(potetoQaRunner.start.mock.calls[0][0]).toMatchObject({ ...candidate, task_id: task.id });

        // 首次验收尚无补件标记，也须使用与签发器一致的冻结判据和路由。
        const acceptance = ['从实际输出读回部署状态'];
        const headed = { ...task, task_type:'dev', executor_kind:'headed-session', status:'in_progress',
          payload: { repo:'zenithjoy-workspace', branch:'cp-original', base_sha:candidate.base,
            headed_manual:'true', work_kind:'coding_mutation', routing_receipt_id:randomUUID(), change_kind:'capability_change' },
          result:{ ...task.result, coding_pathway_selection:{ acceptance } } };
        const route = { id:headed.payload.routing_receipt_id, task_id:task.id, repo:headed.payload.repo,
          work_kind:'coding_mutation', canonical_task_type:'dev', pipeline:'headed_development',
          change_kind:headed.payload.change_kind, orchestrator:'headed-session', router_version:'work-router-v1',
          impact_contract_required:true, map_scope_validation_version:'active-business-node-v1',
          evidence:{base_sha:candidate.base,branch:headed.payload.branch} };
        const routed = {query:(sql,args)=>sql.includes('FROM work_routing_receipts')
          ? Promise.resolve({rows:[route]}) : pool.query(sql,args)};
        const qa = action=>dispatchCodingQa({pool:routed,task:headed,candidate,action,token});
        const first = await qa('start');
        const digest = require('../../scripts/fleet-worker/qa-author-contract.cjs').criteriaDigest(acceptance);
        expect(first).toMatchObject({development_run_id:null,criteria_sha256:digest});
        expect(first.run_id).not.toBe(started.run_id);
        expect(await qa('inspect')).toMatchObject({run_id:first.run_id,criteria_sha256:digest});
        route.superseded=true;
        await expect(qa('start')).rejects.toThrow('route_violation');
        expect(potetoQaRunner.start).toHaveBeenCalledTimes(2);
      });
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('Toonflow 只用原仓 QA grant 回签后置阶段，幂等 run 与前置隔开', async () => {
    const repo = 'perfectuser21/zenithjoy-toonflow';
    const candidate = { repo, pr: 121, base: 'b'.repeat(40), head: 'a'.repeat(40) };
    const merged = { ...candidate, phase: 'post-merge', merge_sha: 'c'.repeat(40), merge_tree: 'd'.repeat(40) };
    const task = { id: randomUUID(), status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
      payload: { repo: 'zenithjoy-toonflow', base_repo: repo, base_sha: candidate.base, base_ref: 'refs/heads/master',
        branch: 'cp-toonflow-postmerge', map_scope: ['toonflow_managed_coding'], current_run_id: randomUUID() },
      result: { ship_candidate: { actor: 'fixture', repo, head_sha: candidate.head, pr_number: candidate.pr },
        ship_terminal: { pr_state: 'MERGED', pr_number: candidate.pr,
          head_sha: candidate.head, merge_sha: merged.merge_sha, pending_criteria: ['原通过条件'] } } };
    let lost = false;
    const potetoQaRunner = {
      start: vi.fn(async () => ({ status: 'accepted' })),
      inspect: vi.fn(async () => lost ? { status: 'exited', exit_code: null, error: 'coding_supervisor_lost' }
        : { status: 'running' }),
    };
    const server = createFleetWorkerServer({ machineId: machine, attemptToken: token, potetoQaRunner });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const grant = { id: 'qa-grant', state: 'active', surface: 'harness', provider: 'codex',
      account_id: 'team6', profile_id: 'managed-coding-toonflow-qa', repo_scope: [repo] };
    const node = { id: 'worker-version', canonical_id: machine, state: 'active', machine_status: 'active',
      endpoints: { worker: `http://127.0.0.1:${server.address().port}` }, grants: [grant] };
    const pool = { query: vi.fn(async sql => ({ rows: sql.includes('FROM execution_nodes') ? [node]
      : sql.includes('FROM execution_grants') ? [grant] : [] })) };
    const options = { pool, task, candidate: merged, action: 'start', token };
    try {
      await directory.withSnapshot({ version: 'fixture', nodes: [node], expiresAt: Date.now() + 30000 }, async () => {
        grant.repo_scope = [repo, 'perfectuser21/cecelia'];
        await expect(dispatchCodingQa(options)).rejects.toThrow('toonflow_coding_grant_denied');
        grant.repo_scope = [repo];
        await expect(dispatchCodingQa({ ...options, candidate: { ...merged, head: merged.base } }))
          .rejects.toThrow('toonflow_post_merge_identity_mismatch');
        expect(potetoQaRunner.start).not.toHaveBeenCalled();
        const pre = await dispatchCodingQa({ ...options, candidate, action: 'inspect' });
        const started = await dispatchCodingQa(options);
        const inspected = await dispatchCodingQa({ ...options, action: 'inspect' });
        expect(started).toMatchObject({ ...merged, task_id: task.id, status: 'accepted' });
        expect(inspected).toMatchObject({ ...merged, task_id: task.id, run_id: started.run_id, status: 'running' });
        expect(pre.run_id).not.toBe(started.run_id);
        const retry = { ...merged, retry: '1' };
        await expect(dispatchCodingQa({ ...options, candidate: retry })).rejects.toThrow('toonflow_post_merge_identity_mismatch');
        lost = true;
        const interrupted = await dispatchCodingQa({ ...options, action: 'inspect' });
        expect(interrupted).toMatchObject({ interruption: 'supervisor_lost', exit_code: null, run_id: started.run_id });
        const retryIdentity = toonflowPostMergeRetryIdentity(task, merged);
        task.result.toonflow_post_merge_qa_failure = { ...retryIdentity, status: interrupted.status,
          exit_code: interrupted.exit_code, signal: interrupted.signal, run_id: interrupted.run_id, interruption: interrupted.interruption };
        task.result.toonflow_post_merge_qa_retry = { ...retryIdentity, attempt: 1, failed_run_id: interrupted.run_id };
        await expect(dispatchCodingQa(options)).rejects.toThrow('toonflow_post_merge_identity_mismatch');
        await expect(dispatchCodingQa({ ...options, candidate: { ...retry, merge_tree: 'e'.repeat(40) } }))
          .rejects.toThrow('toonflow_post_merge_identity_mismatch');
        await expect(dispatchCodingQa({ ...options, candidate: { ...retry, retry: '2' } }))
          .rejects.toThrow('toonflow_post_merge_identity_mismatch');
        const restarted = await dispatchCodingQa({ ...options, candidate: retry });
        const rechecked = await dispatchCodingQa({ ...options, candidate: retry, action: 'inspect' });
        expect(restarted.run_id).not.toBe(started.run_id);
        expect(rechecked.run_id).toBe(restarted.run_id);
        task.result.ship_terminal.merge_sha = 'e'.repeat(40);
        const otherMerge = await dispatchCodingQa({ ...options, candidate: { ...merged,
          merge_sha: task.result.ship_terminal.merge_sha }, action: 'inspect' });
        expect(otherMerge.run_id).not.toBe(started.run_id);
      });
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('通过真实 HTTP 复用 Fleet 认证，读回精确的签名身份', async () => {
    const codingRunner = {
      start: vi.fn(async () => ({ status: 'accepted' })),
      inspect: vi.fn(async () => ({ status: 'exited', exit_code:0, signal:null })),
    };
    const server = createFleetWorkerServer({ machineId: machine, attemptToken: token, codingRunner });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const identity = payload();
      const endpoint = `http://127.0.0.1:${server.address().port}`;
      const result = await submitCodingLaunch({ endpoint, identity, token });
      expect(result).toMatchObject({ ...identity, status: 'accepted' });
      expect(codingRunner.start.mock.calls).toEqual([[identity]]);
      const lookup = {...identity, request_nonce:randomUUID()};
      const observed = await inspectCodingLaunch({ endpoint, identity:lookup, token });
      expect(observed).toMatchObject({...lookup, schema_version:'fleet-coding-inspect/v1', status:'exited', exit_code:0});
      expect(codingRunner.inspect.mock.calls).toEqual([[lookup]]);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it.each(['other_run', 'wrong_signature', 'unknown_status'])('拒绝不可采信的 202 回执（%s）', async mode => {
    const identity = payload();
    const receipt = {
      schema_version: 'fleet-coding-start/v1', ...identity,
      ...(mode === 'other_run' ? { run_id: randomUUID() } : {}),
      status: mode === 'unknown_status' ? 'unknown' : 'accepted',
    };
    const signature = mode === 'wrong_signature' ? 'a'.repeat(64)
      : createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex');
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ receipt, signature }), { status: 202 }));
    await expect(submitCodingLaunch({endpoint:'https://worker.fixture', identity, token, fetchFn}))
      .rejects.toMatchObject({ message: 'coding_worker_receipt_unconfirmed', dispatchUncertain: true });
    expect(fetchFn.mock.calls[0][1].redirect).toBe('error');
  });

  it('明确拒绝可以回队，传输中断或服务器错误保留同次启动待核对', async () => {
    const launch = fetchFn => submitCodingLaunch({ endpoint: 'https://worker.fixture', identity: payload(), token, fetchFn });
    await expect(launch(async () => new Response(JSON.stringify({ error: 'coding_runner_unavailable' }), { status: 503 }))).rejects.toMatchObject({
      message: 'coding_worker_unavailable', dispatchUncertain: false, workerRejectedBeforeSpawn: true,
    });
    await expect(launch(async () => Response.json({ error: 'worker_draining' }, { status: 429 })))
      .rejects.toMatchObject({ dispatchUncertain: false, workerRejectedBeforeSpawn: true });
    await expect(launch(async () => Response.json({ error: 'coding_start_unconfirmed' }, { status: 503 })))
      .rejects.toMatchObject({ dispatchUncertain: true });
    const extraFields = await launch(async () => Response.json({ error: 'worker_draining', task: 'other' }, { status: 429 }))
      .catch(error => error);
    expect(extraFields).not.toHaveProperty('workerRejectedBeforeSpawn');
    await expect(launch(async () => new Response(null, { status: 500 }))).rejects.toMatchObject({ dispatchUncertain: true });
    await expect(launch(async () => { throw Error('fixture_disconnect'); })).rejects.toMatchObject({ dispatchUncertain: true });
  });
});

it('Brain 只接纳精确作者运行的受保护失败枚举，拒绝不同阶段或额外属性',async()=>{
  const identity={ ...payload(),phase:'case-author'};
  async function read(outcome, {authorized=true,code=88,badSignature=false}={}) {
    const receipt={...identity,schema_version:authorized?'fleet-coding-qa-inspect/v1':'fleet-coding-inspect/v1',
      status:'exited',exit_code:code,signal:null,author_outcome:outcome};
    const signature=badSignature?'0'.repeat(64):createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex');
    const fetchFn=async()=>new Response(JSON.stringify({receipt,signature}),{status:200});
    return inspectCodingLaunch({endpoint:'https://worker.fixture',identity,qa:authorized,token,fetchFn});
  }
  const rejected={stage:'review',category:'rejected'};
  await expect(read(rejected)).resolves.toMatchObject({author_outcome:rejected});
  await expect(read({...rejected,details:'untrusted'})).rejects.toThrow('coding_worker_receipt_unconfirmed');
  await expect(read(rejected,{code:0})).rejects.toThrow('coding_worker_receipt_unconfirmed');
  await expect(read(rejected,{badSignature:true})).rejects.toThrow('coding_worker_receipt_unconfirmed');
  await expect(read(rejected,{authorized:false})).rejects.toThrow('coding_worker_receipt_unconfirmed');
});

it('签名客户端拒绝错运行、额外文本和重放阶段，只接受本次作者的反馈',async()=>{
  const {createHash}=await import('node:crypto');
  const pin={...payload(),phase:'case-author',author_task_id:randomUUID(),development_run_id:null,failed_qa_run_id:randomUUID(),
    pr:32,base:'a'.repeat(40),head:'b'.repeat(40),criteria_sha256:'c'.repeat(64)};
  const names=['task_id','author_task_id','run_id','development_run_id','failed_qa_run_id','repo','pr','base','head','criteria_sha256'];
  const binding_sha256=createHash('sha256').update(JSON.stringify(['poteto-qa-author-feedback/v1',...names.map(k=>pin[k])])).digest('hex');
  const event={round:0,binding_sha256,criteria_sha256:pin.criteria_sha256,criterion_sha256:'d'.repeat(64),
    proposal_sha256:'e'.repeat(64),kind:'terminal',reason:'invalid_evidence'};
  const read=(feedback,code=88,qa=true)=>inspectCodingLaunch({endpoint:'https://worker.fixture',identity:pin,token,qa,fetchFn:async()=>{
    const receipt={...pin,schema_version:qa?'fleet-coding-qa-inspect/v1':'fleet-coding-inspect/v1',status:'exited',
      exit_code:code,signal:null,author_feedback:feedback};
    return Response.json({receipt,signature:createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex')});
  }});
  await expect(read([event])).resolves.toMatchObject({author_feedback:[event]});
  for (const bad of [[{...event,binding_sha256:'d'.repeat(64)}],[event,event],[{...event,note:'SECRET'}],[]])
    await expect(read(bad)).rejects.toThrow('coding_worker_receipt_unconfirmed');
  await expect(read([event],0)).rejects.toThrow('coding_worker_receipt_unconfirmed');
  await expect(read([event],88,false)).rejects.toThrow('coding_worker_receipt_unconfirmed');
});

it('交互式 QA 经真实 HTTP 验签保留明确拒绝，拒收任意文本或错绑原因', async () => {
  const identity = { task_id:randomUUID(), run_id:randomUUID(), request_nonce:randomUUID(), machine_id:machine,
    repo:'perfectuser21/cecelia', pr:42, base:'a'.repeat(40), head:'b'.repeat(40),
    development_run_id:null, criteria_sha256:'1'.repeat(64) };
  const state = {status:'exited', exit_code:1, signal:null, qa_failure_reason:'verdict_rejected'};
  const server = createFleetWorkerServer({machineId:machine, attemptToken:token, potetoQaRunner:{inspect:async()=>state}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const read = () => inspectCodingLaunch({endpoint, identity, token, qa:true});
    await expect(read()).resolves.toMatchObject(state);
    state.qa_failure_reason = 'private output';
    await expect(read()).rejects.toThrow();
    state.qa_failure_reason = 'session_failed';
    state.exit_code = 0;
    await expect(read()).rejects.toThrow();
    state.exit_code = 1;
    identity.development_run_id = randomUUID();
    await expect(read()).rejects.toThrow();
  } finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
});
