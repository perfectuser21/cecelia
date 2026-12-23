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
