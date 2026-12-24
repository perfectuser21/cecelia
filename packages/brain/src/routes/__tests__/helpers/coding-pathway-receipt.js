export function codingReceipt(taskId) {
  const source_revision = 'a'.repeat(40);
  const playbook = 'bug-fix';
  return {
    coding_pathway_selection: {
      source_revision, playbook, intent: '修复回归', actor: 'headed:developer', acceptance: ['原用例通过'],
    },
    coding_pathway_verification: {
      source_revision, playbook, task_id: taskId, verdict: 'pass',
      evidence: [{ criterion: '原用例通过', ref: 'https://github.com/org/repo/actions/runs/5', sha256: 'b'.repeat(64) }],
    },
  };
}

export function codingStageReceipt(taskId) {
  const { coding_pathway_selection: selection, coding_pathway_verification: proof } = codingReceipt(taskId);
  selection.acceptance.push('合并后镜像验收', '合并后站点验收');
  const pr_url = 'https://github.com/perfectuser21/cecelia/pull/41';
  const head_sha = 'a'.repeat(40);
  const actor = selection.actor;
  const evidence = [{ ...proof.evidence[0], ref: '/fixture/output.json' }];
  return {
    coding_pathway_selection: selection,
    ship_candidate: {
      schema_version: 1, task_id: taskId, stage: 'candidate', actor, repo: 'perfectuser21/cecelia',
      pr_number: 41, pr_url, head_sha, pr_state: 'OPEN', merged: false,
      evidence: evidence.map(item => ({ path: item.ref, sha256: item.sha256 })),
    },
    coding_pathway_stage_verification: {
      ...proof, actor, pr_url, head_sha, stage: 'candidate', verdict: 'recorded',
      evidence, pending_criteria: selection.acceptance.slice(1),
    },
  };
}

export function withLegacySelectionFields(result, keepModern = false) {
  const { playbook, source_revision, acceptance, ...identity } = result.coding_pathway_selection;
  result.coding_pathway_selection = {
    ...(keepModern ? result.coding_pathway_selection : identity),
    play: playbook, upstream_sha: source_revision, dod: [...acceptance],
  };
  return result;
}

export function frozenShippingTask(id, repo = 'zenithjoy-workspace') {
  const { coding_pathway_selection: selection, ship_candidate: candidate } = codingStageReceipt(id);
  const { head_sha, actor } = candidate;
  const base_sha = 'b'.repeat(40);
  const live = { path: '/tmp/live', command: 'node --test', result: 'PASS', sha256: '1'.repeat(64),
    verifier: 'live', head_sha, base_sha };
  const audit = { ...live, path: '/tmp/audit', result: 'PASS+NOTES', sha256: '2'.repeat(64), verifier: 'audit' };
  const originals = ['3','4'].map(n => ({path:'/tmp/log'+n, command:'npm test', result:'通过', sha256:n.repeat(64)}));
  const [first, second, third] = selection.acceptance;
  candidate.repo = 'perfectuser21/' + repo;
  candidate.pr_url = 'https://github.com/' + candidate.repo + '/pull/41';
  candidate.evidence = [...originals, audit];
  if (repo === 'zenithjoy-workspace') candidate.evidence.push(live, {...live});
  candidate.dod_evidence = {[first]: originals[0].sha256, [second]: originals[1].sha256,
    [third]: repo === 'zenithjoy-workspace' ? live.sha256 : originals[1].sha256};
  const links = [first, second].map(criterion => ({criterion, original_sha256:candidate.dod_evidence[criterion],
    report_sha256:audit.sha256, verifier:audit.verifier, head_sha, base_sha}));
  const task = {id, task_type:'dev', claimed_by:actor, status:'in_progress', executor_kind:'headed-session',
    payload:{repo, branch:'cp-test', work_kind:'coding_mutation', headed_manual:'true', base_sha,
      routing_receipt_id:'cd59158c-95fe-4fcf-aa37-9ef4edb7bb46'},
    result:{coding_pathway_selection:selection, ship_candidate:candidate}};
  return {task, links, candidate};
}
