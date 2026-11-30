export function codingReceipt(taskId) {
  const source_revision = 'a'.repeat(40);
  const playbook = 'bug-fix';
  return {
    coding_pathway_selection: {
      source_revision, playbook, intent: '修复回归', actor: 'headed:developer', acceptance: ['原用例通过'],
    },
    coding_pathway_verification: {
      source_revision, playbook, task_id: taskId, actor: 'headed:developer', verdict: 'pass',
      evidence: [{ criterion: '原用例通过', ref: 'https://github.com/org/repo/actions/runs/5', sha256: 'b'.repeat(64) }],
    },
  };
}

export function codingCandidateReceipt(taskId) {
  const result = codingReceipt(taskId);
  const actor = result.coding_pathway_selection.actor;
  const pr_url = 'https://github.com/org/repo/pull/1';
  const head_sha = 'c'.repeat(40);
  const artifact = { path: '/artifacts/result.json', sha256: 'b'.repeat(64) };
  result.ship_candidate = {
    task_id: taskId, stage: 'candidate', actor, pr_url, head_sha, evidence: [artifact],
  };
  Object.assign(result.coding_pathway_verification, {
    actor, pr_url, head_sha,
    evidence: [{ criterion: result.coding_pathway_selection.acceptance[0], ref: artifact.path, sha256: artifact.sha256 }],
  });
  return result;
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
