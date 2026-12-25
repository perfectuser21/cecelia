import { it, expect } from 'vitest';
import { codingPathwayCompletionError } from '../../lib/coding-pathway-completion.js';
import { buildTerminalUpdate } from '../../lib/task-terminal.js';
import { codingStageReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { createHash, randomUUID } from 'node:crypto';

export function independentFixture(payload, result) {
  const { coding_pathway_selection: selection, ship_candidate: candidate } = result;
  const digest = 'd'.repeat(64);
  const observation = { sha256: digest, observation: '同一输入的实跑结果' };
  const run = verdict => ({ thread_id: randomUUID(), events_sha256: digest, verdict });
  return {
    schema_version: 'poteto-independent-e2e/v1', task_id: candidate.task_id,
    repo: candidate.repo, pr: candidate.pr_number, base: payload.base_sha, head: candidate.head_sha,
    development_actor: candidate.actor, development_run_id: payload.current_run_id ?? null,
    qa_run_id: randomUUID(), qa_actor: 'independent:qa',
    playbook: selection.playbook, source_revision: selection.source_revision, verdict: 'PASS',
    codex: { base: run('FAIL'), head: run('PASS') },
    evidence: selection.acceptance.map(criterion => ({
      criterion, input_sha256: digest, base: observation, head: observation,
    })),
  };
}

export function independentCompletionCases(database) {
  it('Toonflow 终态只接受原运行同候选的真实双版验证', async () => {
    const db = database();
    const id = randomUUID(), run = randomUUID();
    const repo = 'perfectuser21/zenithjoy-toonflow', base = 'd'.repeat(40);
    const payload = { repo: 'zenithjoy-toonflow', base_repo: repo, base_ref: 'refs/heads/master',
      base_sha: base, branch: 'cp-toonflow-verification', map_scope: ['toonflow_managed_coding'], current_run_id: run };
    const result = codingStageReceipt(id);
    const { stage, pending_criteria, ...proof } = result.coding_pathway_stage_verification;
    const url = `https://github.com/${repo}/pull/41`;
    const head = result.ship_candidate.head_sha;
    Object.assign(result.ship_candidate, { repo, pr_url: url });
    result.coding_pathway_stage_verification.pr_url = url;
    result.coding_pathway_verification = { ...proof, pr_url: url, verdict: 'pass',
      evidence: result.coding_pathway_selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion })) };
    result.independent_e2e = { body: 'fixture', signature: 'signed-by-worker' };
    const independent = independentFixture(payload, result);
    await db.query("INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,'codex_dev','in_progress',$2,$3)", [id, payload, result]);
    const { sql, params } = buildTerminalUpdate(id, 'completed', {
      onlyIfStatus: 'in_progress', codingMergeProof: { prUrl: url, headSha: head },
    });
    expect((await db.query(sql, params)).rowCount).toBe(0);
    for (const patch of [{ head: 'c'.repeat(40) }, { development_run_id: randomUUID() }, { verdict: 'FAIL' }, { qa_actor: proof.actor }, { evidence: [] }, {}]) {
      result.independent_e2e = { ...independent, ...patch };
      await db.query('UPDATE tasks SET result=$2 WHERE id=$1', [id, result]);
      const allowed = Object.keys(patch).length === 0;
      expect(codingPathwayCompletionError({ id, task_type: 'codex_dev', payload, result }, 'completed') === null).toBe(allowed);
      expect((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    }
  });

  it('有头候选可沿最新受保护基线读取实测，两次运行必须同输入且候选成功', async () => {
    const db = database();
    const id = randomUUID(), result = codingStageReceipt(id);
    const { ship_candidate: candidate, coding_pathway_selection: selection } = result;
    const { stage, pending_criteria, ...proof } = result.coding_pathway_stage_verification;
    result.coding_pathway_verification = { ...proof, verdict: 'pass',
      evidence: selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion })) };
    const payload = { branch:'cp-test', work_kind:'coding_mutation', base_sha:'d'.repeat(40) };
    const hash = value => createHash('sha256').update(value).digest('hex');
    const output = { input_sha256: hash('input'), output_sha256: hash('output') };
    const pair = { count: selection.acceptance.length, thread_id: randomUUID(), events_sha256:hash('events'), digest:hash('digest'),
      base:{...output,revision:'b'.repeat(40),code:1}, head:{...output,revision:candidate.head_sha,code:0} };
    const independent = { schema_version:'poteto-direct-cli-e2e/v1', repo:candidate.repo, pr:candidate.pr_number,
      branch:payload.branch, task_id:id, qa_run_id:randomUUID(), development_run_id:null, actor:'independent:qa',
      development_actor:candidate.actor, playbook:selection.playbook, source_revision:selection.source_revision,
      intent_sha256:hash(selection.intent), criteria_sha256:hash(JSON.stringify(selection.acceptance)),
      input_sha256:output.input_sha256, verdict:'PASS', comparisons:[pair],
      checks:selection.acceptance.map(criterion=>({passed:true,criterion_sha256:hash(criterion),reason_sha256:hash('reason')})) };
    await db.query("INSERT INTO tasks (id,task_type,status,claimed_by,payload,result) VALUES ($1,'dev','in_progress',$2,$3,$4)",
      [id,candidate.actor,payload,result]);
    const {sql, params} = buildTerminalUpdate(id,'completed',{onlyIfStatus:'in_progress',
      codingMergeProof:{prUrl:candidate.pr_url,headSha:candidate.head_sha}});
    for (const change of [{code:1}, {revision:'e'.repeat(40)}, {input_sha256:hash('wrong')}, {}]) {
      result.independent_e2e = {...independent, comparisons:[{...pair, head:{...pair.head,...change}}]};
      await db.query('UPDATE tasks SET result=$2 WHERE id=$1',[id,result]);
      const allowed = Object.keys(change).length === 0;
      expect(codingPathwayCompletionError({id,task_type:'dev',claimed_by:candidate.actor,payload,result},'completed') === null).toBe(allowed);
      expect((await db.query(sql,params)).rowCount).toBe(allowed?1:0);
    }
  });
}

export function shippingCompletionCases(database) {
  recoveryCases(database);
  it('Toonflow 原生交付在 PostgreSQL 和 PATCH 同时保护已授权的下一棒', async () => {
    const db = database();
    const { shipping, mergeSha } = await import('../../lib/__tests__/toonflow-delivery-fixture.js');
    const { task } = shipping();
    const { id, claimed_by: actor, payload, result, task_type } = task;
    const { repo, pr_url, pr_number, head_sha } = result.ship_candidate;
    const terminal = { schema_version: 1, task_id: id, repo, actor, pr_url, pr_number, head_sha,
      pr_state: 'MERGED', merge_sha: mergeSha, pending_criteria: [] };
    const proof = { prUrl: pr_url, headSha: head_sha };
    const plan = { schema_version: 1, task_id: id, actor, run_id: payload.current_run_id,
      next_steps: [{ kind: 'dispatch_headless', title: '复核', detail: '核对链接' }] };
    await db.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS description text');
    for (const [description, patch, allowed] of [
      ['完成修改', {}, true],
      ['无需登记下一棒', { coding_pathway_prep_prd: { ...plan, prd: '旧单', next_steps: [] } }, true],
      ['合并后登记下一棒', { coding_pathway_prep_prd: { ...plan, prd: '旧单' } }, false],
      ['合并后登记下一棒', { toonflow_follow_up: plan }, false],
      ['合并后登记下一棒', {}, false],
      ['Please create a follow-up task.', {}, false],
    ]) {
      const current = { ...result, ...patch };
      await db.query(`INSERT INTO tasks(id,task_type,status,claimed_by,payload,result,description)
        VALUES ($1,$2,'in_progress',$3,$4,$5,$6)`, [id,task_type,actor,payload,current,description]);
      const opts = { onlyIfStatus: 'in_progress', codingMergeProof: proof, mergeResult: { ship_terminal: terminal } };
      const { sql, params } = buildTerminalUpdate(id, 'completed', opts);
      expect(codingPathwayCompletionError({ ...task, description, result: current }, 'completed', { terminal }) === null).toBe(allowed);
      expect((await db.query(sql, params)).rowCount, description).toBe(allowed ? 1 : 0);
      if (patch.toonflow_follow_up) {
        const durable = buildTerminalUpdate(id, 'completed', { ...opts, durablePostMerge: true,
          mergeResult: { ...opts.mergeResult, toonflow_post_merge_relay: { state: 'pending' } } });
        expect((await db.query(durable.sql, durable.params)).rowCount).toBe(1);
      }
      await db.query('DELETE FROM tasks WHERE id=$1', [id]);
    }
  });
  it('真实中央技能候选不经二次签发，SQL 与 JS 共用同一判据和同一候选', async () => {
    const db = database();
    const id = randomUUID(), payload = {work_kind:'coding_mutation',repo:'cecelia',base_sha:'b'.repeat(40)};
    const {ship_candidate:candidate,coding_pathway_selection:selection} = codingStageReceipt(id);
    const digest='d'.repeat(64), actor=selection.actor;
    const item = {verifier:'independent',head_sha:candidate.head_sha,command:'node --test',result:'PASS',
      path:'/tmp/verification',sha256:digest};
    const bindings = Object.fromEntries(selection.acceptance.map(criterion=>[criterion,digest]));
    await db.query("INSERT INTO tasks (id,task_type,status,claimed_by,payload) VALUES ($1,'dev','in_progress',$2,$3)",
      [id,actor,payload]);
    const {sql, params}=buildTerminalUpdate(id,'completed',{onlyIfStatus:'in_progress',
      codingMergeProof:{prUrl:candidate.pr_url,headSha:candidate.head_sha}});
    const terminal={schema_version:1,task_id:id,repo:candidate.repo,actor,pr_number:candidate.pr_number,
      pr_url:candidate.pr_url,head_sha:candidate.head_sha,pr_state:'MERGED',merge_sha:'e'.repeat(40),pending_criteria:[]};
    for (const [patch, allowed, extra] of [
      [{dod_evidence:{...bindings,extra:digest}},false], [{evidence:[{...item,verifier:actor+'\t'}]},false],
      [{},false,{coding_pathway_qa_failure:null}], [{},false,{ship_terminal:null}],
      [{},false,{ship_terminal:{...terminal,head_sha:'f'.repeat(40)}}],
      [{evidence:[{...item,verifier:actor}]},false], [{evidence:[{...item,result:'FAIL'}]},false],
      [{evidence:[{...item,head_sha:payload.base_sha}]},false], [{evidence:[{...item,path:'https://example.org'}]},false],
      [{dod_evidence:{}},false], [{current_run_id:randomUUID()},false], [{},true,{qa_stage_seal:{task_id:id,head:candidate.head_sha}}],
    ]) {
      const result={ship_terminal:terminal,...extra,coding_pathway_selection:selection,ship_candidate:{...candidate,evidence:[item],dod_evidence:bindings,...patch}};
      await db.query('UPDATE tasks SET result=$2 WHERE id=$1',[id,result]);
      expect(codingPathwayCompletionError({id,task_type:'dev',claimed_by:actor,payload,result},'completed')===null).toBe(allowed);
      expect((await db.query(sql,params)).rowCount).toBe(allowed?1:0);
    }
  });
}

export function previousExecution(candidate, selection, base) {
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const {task_id, actor, repo, pr_number:pr} = candidate;
  const head = 'e'.repeat(40), authority_digest = '9'.repeat(64), retry = '51214782821';
  const criteria_sha256 = hash(selection.acceptance);
  const run_id = hash([task_id,null,actor,repo,pr,base,head,authority_digest,criteria_sha256,retry])
    .slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.+)$/, '$1-$2-$3-$4-$5');
  return {code:'CODING_MERGE_INDEPENDENT_RUN_FAILED',exit_code:1,development_run_id:null,
    repo,pr,base,head,run_id,criteria_sha256,authority_digest,retry};
}

function recoveryCases(database) {
  it('同一交互单换版须重新验证全部判据，原执行失败在普通和孤儿结单后可追溯', async () => {
    const db = database();
    const id = randomUUID(), base_sha = 'b'.repeat(40);
    const {ship_candidate:c,coding_pathway_selection:selection} = codingStageReceipt(id);
    selection.acceptance = ['新版本对照 "原输出", 保留空格','拒绝重放'];
    const {repo,actor,head_sha,pr_url,pr_number} = c;
    const failure = previousExecution(c, selection, base_sha);
    const item = {verifier:'independent',head_sha,base_sha:'d'.repeat(40),command:'node --test',
      result:'PASS+NOTES',path:'/tmp/independent',sha256:'c'.repeat(64)};
    const payload = {work_kind:'coding_mutation',repo:'cecelia',headed_manual:'true',base_sha,
      routing_receipt_id:randomUUID(), branch:'cp-recovery'};
    const bindings = Object.fromEntries(selection.acceptance.map(k=>[k,item.sha256]));
    const terminal = {schema_version:1,task_id:id,repo,actor,pr_number,pr_url,head_sha,pr_state:'MERGED',
      merge_sha:'7'.repeat(40),pending_criteria:[]};
    const result = {ship_terminal:terminal,coding_pathway_qa_failure:failure,coding_pathway_selection:selection,
      ship_candidate:{...c,evidence:[item],dod_evidence:bindings}};
    const task = {id,task_type:'dev',executor_kind:'headed-session',status:'in_progress',claimed_by:actor,payload,result};
    const {readShippingEvidence,CODING_PATHWAY_COMPLETION_SQL,codingPathwayReadbackTerminalStatus} =
      await import('../../lib/coding-pathway-completion.js');
    const {checkCodingDelivery} = await import('../../lib/coding-delivery-readback.js');
    const pr = {url:pr_url,state:'MERGED',baseRefName:'main',headRefName:payload.branch,
      isCrossRepository:false,headRefOid:head_sha,mergeCommit:{oid:terminal.merge_sha}};
    const deliver = (bucket, parent) => checkCodingDelivery(task, pr, async ([command, path]) => {
      if (command === 'pr') return [{name:'源码保底通过',bucket}];
      if (path.includes('/compare/')) return {status:'ahead',ancestor:terminal.merge_sha};
      return {base:parent};
    });
    expect(await deliver('fail',item.base_sha)).toBe('pr_evidence_pending');
    expect(await deliver('pass',base_sha)).toBe('pr_identity_mismatch');
    expect(await deliver('pass',item.base_sha)).toBe(true);
    await db.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS executor_kind text');
    for (const [name,change] of [
      ['旧提交', t=>{t.result.ship_candidate.head_sha=t.result.ship_terminal.head_sha=t.result.ship_candidate.evidence[0].head_sha=failure.head;}],
      ['历史业务拒绝', t=>{t.result.independent_e2e={verdict:'FAIL'};}],
      ['身份异常', t=>{t.executor_kind='external-worker';}],
      ['缺少运行标识', t=>{delete t.result.coding_pathway_qa_failure.run_id;}],
      ['错任务', t=>{t.result.coding_pathway_qa_failure=previousExecution({...c,task_id:randomUUID()},selection,base_sha);}],
      ['错判据', t=>{t.result.coding_pathway_selection.acceptance.reverse();}],
      ['错PR', t=>{t.result.coding_pathway_qa_failure.pr++;}],
      ['错运行', t=>{t.result.coding_pathway_qa_failure.run_id=randomUUID();}],
      ['错来源', t=>{t.result.coding_pathway_qa_failure.authority_digest='1'.repeat(64);}],
      ['明确拒绝', t=>{t.result.coding_pathway_qa_failure.verdict='FAIL';}],
      ['其他退出', t=>{t.result.coding_pathway_qa_failure.exit_code=88;}],
      ['非交互', t=>{t.payload.headed_manual='false';}],
      ['自审', t=>{t.result.ship_candidate.evidence[0].verifier=actor;}],
      ['再次失败', t=>{t.result.ship_candidate.evidence[0].result='FAIL';}],
      ['缺基线', t=>{delete t.result.ship_candidate.evidence[0].base_sha;}],
      ['缺判据', t=>{delete t.result.ship_candidate.dod_evidence[selection.acceptance[0]];}],
      ['部分自证', t=>{
        t.result.ship_candidate.evidence.push({path:'/local',command:'test',result:'PASS',sha256:'8'.repeat(64)});
        t.result.ship_candidate.dod_evidence[selection.acceptance[0]]='8'.repeat(64);
      }],
      ['新提交独立通过', null],
    ]) {
      const current = structuredClone(task);
      change?.(current);
      const allowed = !change;
      expect(Boolean(readShippingEvidence(current)),name).toBe(allowed);
      for (const row of [current,{...current,status:'failed',claimed_by:null,
        payload:{...current.payload,error_details:{type:'orphan_detected'}}}]) {
        const gate = await db.query(`SELECT ${CODING_PATHWAY_COMPLETION_SQL} AS allowed
          FROM jsonb_populate_record(NULL::tasks,$1) AS tasks`,[row]);
        expect(gate.rows[0].allowed,name).toBe(allowed);
      }
    }
    await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,executor_kind,payload,result) VALUES($1,'dev','in_progress',$2,'headed-session',$3,$4)",
      [id,actor,payload,result]);
    const {sql,params}=buildTerminalUpdate(id,'completed',{onlyIfStatus:'in_progress',codingMergeProof:{prUrl:pr_url,headSha:head_sha}});
    expect((await db.query(sql,params)).rowCount).toBe(1);
    const saved=(await db.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
    expect(saved.result.coding_pathway_qa_failure).toEqual(failure);
    expect(codingPathwayReadbackTerminalStatus(saved,id)).toBe('completed');
    expect(readShippingEvidence(saved).previous_failure).toMatchObject({run_id:failure.run_id,exit_code:1,reason:'unknown'});
  });
}
