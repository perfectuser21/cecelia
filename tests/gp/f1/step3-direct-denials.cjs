const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const root = pathToFileURL(process.cwd() + '/packages/brain/').href;
const hash = (x) => createHash('sha256').update(x).digest('hex');
(async () => {
  const { issuePotetoQa, potetoQaObservationDigest } = await import(
    root + 'scripts/fleet-worker/poteto-qa-issuer.mjs'
  );
  const { readIndependentE2E } = await import(root + 'src/lib/poteto-independent-e2e.js');
  const express=require('express');
  const {once}=require('node:events');
  const {createCodingMergeGateRouter}=await import(root+'src/routes/coding-merge-gate.js');
  const localFetch=globalThis.fetch;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const repo = 'perfectuser21/cecelia',
    pr = 42,
    base = 'a'.repeat(40),
    head = 'b'.repeat(40),
    branch = 'cp-guard-test';
  const criterion = '去重后保留两项',
    stdin = 'x x y',
    actor = 'dev',
    qaActor = 'reviewer';
  const pr_url = 'https://github.com/' + repo + '/pull/' + pr,
    playbook = 'bug-fix',
    source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  async function exercise(mode) {
    const id = randomUUID(),
      acceptance = [criterion],
      pending = [];
    if (mode === 'stage') {
      acceptance.push('合并后读回');
      pending.push(acceptance[1]);
    }
    const pin = {
      task_id: id, repo, pr, base, head,
      run_id: randomUUID(),
      development_run_id: null,
      criteria_sha256: hash(JSON.stringify(acceptance)),
    };
    const evidence = { criterion, ref: '/test/result', sha256: hash('sample') };
    const result = {
      coding_pathway_selection: { actor, playbook, source_revision, intent: '验证去重', acceptance },
      ship_candidate: {
        schema_version: 1,
        task_id: id,
        repo,
        pr_number: pr,
        pr_url,
        head_sha: head,
        actor,
        stage: 'candidate',
        pr_state: 'OPEN',
        merged: false,
        evidence: [{ path: evidence.ref, sha256: evidence.sha256 }],
      },
      coding_pathway_stage_verification: {
        schema_version: 1,
        task_id: id,
        actor,
        playbook,
        source_revision,
        head_sha: head,
        pr_url,
        stage: 'candidate',
        verdict: 'recorded',
        pending_criteria: pending,
        evidence: [evidence],
      },
    };
    const task = {
      id,
      claimed_by: actor,
      status: 'in_progress',
      task_type: 'dev',
      executor_kind: 'headed-session',
      result,
      payload: {
        branch,
        repo: 'cecelia',
        base_sha: base,
        routing_receipt_id: randomUUID(),
        work_kind: 'coding_mutation',
        headed_manual: 'true',
      },
    };
    const pull = {
      repo,
      pr,
      base,
      head,
      state: 'OPEN',
      merged: false,
      head_ref: branch,
      base_ref: 'refs/heads/main',
    };
    if (mode === 'prior') result.coding_pathway_qa_failure = { exit_code: 88, run_id: randomUUID() };
    let afterSessionReads = 0;
    const late = { exit_code: 88, run_id: randomUUID() };
    const prior = mode === 'late' ? structuredClone(late) : structuredClone(result.coding_pathway_qa_failure),
      writes = [],
      calls = [];
    let legacyCalls = 0,
      sessions = 0;
    function execute(revision, input, fail = false) {
      assert.ok([base, head].includes(revision));
      const code =
        'const rows=require("node:fs").readFileSync(0,"utf8").split(" ");console.log(' +
        (revision === base ? 'rows.length' : 'new Set(rows).size') +
        ');' +
        (fail ? 'process.exitCode=1;' : '');
      const r = spawnSync(process.execPath, ['-e', code], {
        input,
        encoding: 'utf8',
        env: {},
        timeout: 5000,
      });
      if (r.error) throw r.error;
      assert.equal(r.status, fail ? 1 : 0);
      calls.push([revision, input, r.stdout.trim(), r.status]);
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    function events(answer, items = []) {
      return [
        { type: 'thread.started', thread_id: randomUUID() },
        { type: 'turn.started' },
        ...items,
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } },
        { type: 'turn.completed' },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n');
    }
    async function runRevision(q) {
      legacyCalls++;
      const r = execute(q.revision, q.stdin),
        passed = r.stdout.trim() === '2';
      const record = {
        provider: 'codex',
        code: 0,
        repo,
        revision: q.revision,
        actor: q.qa_actor,
        qa_run_id: q.qa_run_id,
        stdin_sha256: hash(q.stdin),
        observations: [
          {
            criterion,
            passed,
            observation: r.stdout,
            bytes: Buffer.from(r.stdout),
            case_id: null,
            case_pin: { kind: 'sha256', value: hash(stdin) },
          },
        ],
      };
      return {
        ...record,
        stdout: events({
          verdict: passed ? 'PASS' : 'FAIL',
          evidence_sha256: potetoQaObservationDigest(record),
        }),
      };
    }
    async function runSession(request, {compareCli}) {
      sessions++;
      const args = { args: ['count'], stdin };
      const pair = await compareCli(request, args, ({ revision, operation }) => {
        assert.deepEqual(operation, { entry: 'count.cjs', ...args });
        return execute(revision, operation.stdin, mode === 'exit' && revision === head);
      });
      const receipt = JSON.stringify(pair),
        call = {
          id: 'compare',
          type: 'mcp_tool_call',
          server: 'direct',
          tool: 'compare_cli',
          arguments: args,
        };
      const passed = pair.evidence.base.stdout.trim() === '3' && pair.evidence.head.stdout.trim() === '2';
      const answer = {
        digest: pair.digest,
        verdict: mode === 'fail' ? 'FAIL' : 'PASS',
        checks: [
          {
            criterion,
            passed: passed && mode !== 'check',
            reason: pair.evidence.base.stdout + ' -> ' + pair.evidence.head.stdout,
          },
        ],
      };
      if (mode === 'actor') task.claimed_by = 'other';
      if (mode === 'base') pull.base = 'd'.repeat(40);
      if (mode === 'head') pull.head = 'e'.repeat(40);
      if (mode === 'digest') answer.digest = hash('unrelated');
      if (mode === 'missing-check') answer.checks = [];
      const items = [
        { type: 'item.started', item: call },
        {
          type: 'item.completed',
          item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: receipt }] } },
        },
      ];
      return { receipt, stdout: events(answer, mode === 'missing-tool' ? [] : items) };
    }
    const probes = [];
    let policyReads = 0;
    let policy = null;
    if (mode.startsWith('f1-')) {
      const authority = {
        schema_version: 'f1-authority/v1',
        digest: '9'.repeat(64),
        activity_id: 'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b',
        workflow_id: '3c55862e-8507-4e8f-a249-a2db302a0c69',
        capability_id: 'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',
        activity_version_id: randomUUID(),
        workflow_version_id: randomUUID(),
        revision: 'e'.repeat(40),
        source_set_sha256: 'b'.repeat(64),
        contract_sha256: 'c'.repeat(64),
        layers: ['scripted', 'unexpected_observation', 'exploration'].map((layer, i) => ({
          layer,
          case_id: `f1.${layer}`,
          criterion: `F1 ${layer}`,
          driver_path: `packages/brain/scripts/f1-authority/${layer}.mjs`,
          content_sha256: String(i + 1).repeat(64),
        })),
      };
      authority.digest = '3903bf8c139b5f2096464be937f6c2ed3d04aae8dde64b6bcced0f4df250df21';
      policy = authority;
      pin.authority_digest = policy.digest;
    }
    const deps = {
      signingKey: privateKey,
      readTask: async () => {
        // 模型返回后先核验一次。最后写入前的再次读取收到对同一候选的拒绝。
        if (mode === 'late' && sessions && ++afterSessionReads === 2) result.coding_pathway_qa_failure = late;
        return structuredClone(task);
      },
      readPullRequest: async () => pull,
      readAuthority: async () => (mode === 'f1-drift' && policyReads++ ? null : structuredClone(policy)),
      readIsolatedEvidence:
        mode === 'f1-no-probe'
          ? undefined
          : async (request) => {
              const { f1LayerObservation } = await import(root + 'src/f1-authority-evidence/evidence.js');
              assert.deepEqual(request.f1_authority, policy);
              assert.equal(request.qa_run_id, pin.run_id);
              assert.equal(request.task_id, id);
              assert.equal(request.stdin_sha256, hash(request.stdin));
              const baseline = request.revision === base;
              probes.push(request.revision);
              const observations = request.criteria.map(({ criterion }, i) => {
                const exit = baseline || (mode === 'f1-failed' && i === 1) ? 1 : 0;
                const f1_layer = f1LayerObservation(
                  policy,
                  policy.layers[i],
                  request,
                  exit,
                  Buffer.from(criterion),
                  Buffer.alloc(0),
                );
                return {
                  criterion,
                  passed: !exit,
                  f1_layer,
                  bytes: Buffer.from(JSON.stringify({ f1_layer })),
                };
              });
              if ((baseline && mode === 'f1-missing-base') || (!baseline && mode === 'f1-missing-head'))
                observations.pop();
              return { ...request, observations, task_id: mode === 'f1-cross' ? randomUUID() : id };
            },
      runRevision,
      writeProof: async ({ independent_e2e }) => {
        writes.push(independent_e2e);
        result.independent_e2e = independent_e2e;
        return readIndependentE2E(task, pin, publicKey, [], policy)?.qa_run_id === pin.run_id;
      },
    };
    if (mode !== 'legacy')
      deps.directCli = { entry: 'count.cjs', image: 'sha256:' + hash('node'), runSession };
    const job = {
      pin,
      stdin,
      qaActor: mode === 'self' ? actor : qaActor,
      afterMerge: mode === 'pending' ? [criterion] : [],
    };
    if(mode==='sealed')result.qa_stage_seal={stage:'candidate'};
    const before = structuredClone(policy);
    const issued = issuePotetoQa(job, deps);
    if (mode === 'f1-valid') {
      const envelope = await issued;
      assert.deepEqual(writes, [envelope]);
      assert.deepEqual(probes, [base, head]);
      assert.deepEqual(policy, before);
      const proof = JSON.parse(Buffer.from(envelope.body, 'base64url'));
      assert.deepEqual(
        proof.f1_base_layers.map((row) => row.exit_code),
        [1, 1, 1],
      );
      assert.deepEqual(
        proof.f1_authority.layers.map((row) => row.exit_code),
        [0, 0, 0],
      );
      assert.equal(readIndependentE2E(task, pin, publicKey, [], policy)?.verdict, 'PASS');
      assert.equal(readIndependentE2E(task, pin, publicKey), null);
      assert.equal(
        readIndependentE2E(task, pin, publicKey, [], { ...policy, digest: hash('changed') }),
        null,
      );
      return;
    }
    if (mode === 'legacy' || mode === 'valid') {
      const envelope = await issued;
      assert.deepEqual(writes, [envelope]);
      assert.deepEqual(readIndependentE2E(task, pin, publicKey), {
        qa_actor: qaActor,
        qa_run_id: pin.run_id,
        base,
        head,
        verdict: 'PASS',
        pending_criteria: [],
      });
      assert.equal(legacyCalls, mode === 'legacy' ? 2 : 0);
      assert.equal(sessions, mode === 'legacy' ? 0 : 1);
      assert.deepEqual(calls, [
        [base, stdin, '3', 0],
        [head, stdin, '2', 0],
      ]);
      // 同一正式路由及事务逻辑，替换 GitHub 远端和数据库存储，使用回环 HTTP。
      const token=randomUUID();
      process.env.CECELIA_INTERNAL_TOKEN=token;
      process.env.GITHUB_TOKEN=randomUUID();
      let live=base,row,count=0;
      globalThis.fetch=async url=>Response.json(String(url).endsWith('/git/ref/heads/main')
        ? {ref:'refs/heads/main',object:{type:'commit',sha:live}}
        : {number:pr,html_url:pr_url,state:'open',draft:false,merged:false,
          head:{sha:head,ref:branch,repo:{full_name:repo}},base:{ref:'main',sha:base,repo:{full_name:repo,default_branch:'main'}}});
      const pool={query:async(sql,values)=>{
        if(sql.includes('UPDATE tasks')){
          count++;
          row.result.independent_e2e=values[3];
          return {rows:[{independent_e2e:values[3]}]};
        }
        return {rows:[{...row,canonical_f1_required:false,canonical_f1_route_valid:true}]};
      }};
      const app=express();
      app.use(express.json(),createCodingMergeGateRouter({pool,independentPublicKey:publicKey,
        transaction:(db,_id,fn)=>fn(db),readCandidateImpact:async()=>({required:false})}));
      const server=app.listen(0,'127.0.0.1');
      try{
        await once(server,'listening');
        const endpoint='http://127.0.0.1:'+server.address().port+'/candidate/independent?'+new URLSearchParams({repo,pr,base,head});
        async function api(proof,status,expected){
          const prior=structuredClone(row);
          const response=await localFetch(endpoint,{method:proof?'POST':'GET',
            headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
            body:proof?JSON.stringify({independent_e2e:proof}):undefined,signal:AbortSignal.timeout(5000)});
          const output=await response.json();
          assert.equal(response.status,status,JSON.stringify(output));
          assert.equal(count,expected);
          if(status===409){
            assert.equal(output.verdict,'blocked');
            assert.deepEqual(row,prior);
          } else {
            assert.equal(output.independent.qa_run_id,pin.run_id);
            assert.equal(output.independent.verdict,'PASS');
          }
        }
        const blank=()=>{row=structuredClone(task);delete row.result.independent_e2e;};
        const signed=change=>{
          const body=JSON.parse(Buffer.from(envelope.body,'base64url'));
          change(body);
          const bytes=Buffer.from(JSON.stringify(body));
          const signature=require('node:crypto').sign(null,bytes,privateKey);
          assert.ok(require('node:crypto').verify(null,bytes,publicKey,signature));
          return {body:bytes.toString('base64url'),signature:signature.toString('base64url')};
        };
        blank();
        if(mode==='legacy'){
          await api(signed(p=>{p.codex.head.thread_id=p.codex.base.thread_id}),409,0);
          await api(signed(p=>{p.qa_actor=actor}),409,0);
          await api(envelope,200,1);
          await api(null,200,1);
        } else {
          await api({...envelope,signature:'x'.repeat(86)},409,0);
          for(const alter of [
            t=>{t.result.coding_pathway_qa_failure={exit_code:88,head,base,run_id:randomUUID()}},
            t=>{t.result.qa_stage_seal={stage:'candidate'}},
            t=>{t.claimed_by='different'},
            t=>{t.payload.branch='cp-other'}
          ]){
            blank();alter(row);await api(envelope,409,0);
          }
          blank();
          live='e'.repeat(40);await api(envelope,409,0);live=base;

        // 每次只改一项再用隔离密钥签名。确认拒绝来自业务校验，排除无效签名干扰。
        const crypto=require('node:crypto');
        for(const change of [
          p=>{p.checks[0].pending='after_merge'},p=>{p.checks[0].passed=false},
          p=>{p.verdict='FAIL'},p=>{p.head.code=1},p=>{p.actor=actor},
          p=>{p.base.revision=head},p=>{p.head.revision=base},p=>{p.task_id=randomUUID()},
          p=>{p.branch='other'},p=>{p.pr++},p=>{p.repo='other/repo'},
          p=>{p.head.input_sha256=hash('different')},p=>{delete p.base.output_sha256},
          p=>{delete p.events_sha256},p=>{delete p.thread_id},p=>{p.checks=[]},
          p=>{p.verdict='PASS+NOTES';delete p.notes}
        ]){
          const body=JSON.parse(Buffer.from(envelope.body,'base64url'));
          change(body);
          const bytes=Buffer.from(JSON.stringify(body));
          const signature=crypto.sign(null,bytes,privateKey);
          assert.ok(crypto.verify(null,bytes,publicKey,signature));
          const copy=structuredClone(task);
          copy.result.independent_e2e={body:bytes.toString('base64url'),signature:signature.toString('base64url')};
          assert.equal(readIndependentE2E(copy,pin,publicKey),null,String(change));
          await api(copy.result.independent_e2e,409,0);
        }
        for(const change of [
          t=>{t.result.coding_pathway_stage_verification.pending_criteria=[criterion]},
          t=>{t.result.qa_stage_seal={stage:'candidate'}},t=>{t.payload.branch='different'},
          t=>{t.result.coding_pathway_selection.intent='different'},
          t=>{t.result.ship_candidate.head_sha=base}
        ]){
          const copy=structuredClone(task);
          change(copy);
          assert.equal(readIndependentE2E(copy,pin,publicKey),null);
        }
        await api(envelope,200,1);
        await api(null,200,1);
        const other=signed(p=>{p.qa_run_id=randomUUID()});
        const incoming=structuredClone(task);
        incoming.result.independent_e2e=other;
        assert.equal(readIndependentE2E(incoming,pin,publicKey)?.verdict,'PASS');
        await api(other,409,1);
        live='d'.repeat(40);await api(null,409,1);live=base;
        await api(null,200,1);
        assert.deepEqual(row.result.independent_e2e,envelope);
        assert.deepEqual(result.independent_e2e,envelope);

        assert.equal(readIndependentE2E(task, pin, publicKey, [criterion]), null);
        result.coding_pathway_qa_failure = { exit_code: 88 };
        assert.equal(readIndependentE2E(task, pin, publicKey), null);
        delete result.coding_pathway_qa_failure;
        assert.equal(readIndependentE2E(task, pin, publicKey)?.verdict, 'PASS');
        task.claimed_by = 'other';
        assert.equal(readIndependentE2E(task, pin, publicKey), null);
        }
      } finally {
        server.close();
        server.closeAllConnections();
        globalThis.fetch=localFetch;
      }
      return;
    }
    await assert.rejects(
      issued,
      (error) => {
        assert.match(error.message, /^(poteto_qa_|direct_qa_)/);
        return true;
      },
      mode,
    );
    assert.deepEqual(policy, before);
    assert.deepEqual(writes, [], mode);
    assert.equal(result.independent_e2e, undefined, mode);
    assert.deepEqual(result.coding_pathway_qa_failure, prior, mode);
    assert.equal(legacyCalls, 0, mode);
    if (['self', 'stage', 'pending', 'prior', 'sealed','f1-no-probe'].includes(mode)) {
      assert.equal(sessions, 0, mode);
      assert.deepEqual(calls, [], mode);
    } else {
      assert.equal(sessions, 1, mode);
      assert.deepEqual(
        calls,
        [
          [base, stdin, '3', 0],
          [head, stdin, '2', mode === 'exit' ? 1 : 0],
        ],
        mode,
      );
    }
  }
  const modes = [
    'legacy','fail','exit','check','missing-tool','missing-check','digest',
    'actor','base','head','self','stage','pending','prior','valid','late','sealed',
    'f1-valid','f1-missing-base','f1-missing-head','f1-failed','f1-cross','f1-drift','f1-no-probe',
  ];
  for (const mode of modes) {
    await exercise(mode);
    console.log('核验通过 ' + mode);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
