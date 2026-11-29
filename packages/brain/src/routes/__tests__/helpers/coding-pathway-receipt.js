export function codingReceipt(taskId) {
  const source_revision = 'a'.repeat(40);
  const playbook = 'bug-fix';
  return {
    coding_pathway_selection: {
      source_revision, playbook, intent: '修复回归', actor: 'headed:developer', acceptance: ['原用例通过'],
    },
    coding_pathway_verification: {
      source_revision, playbook, task_id: taskId, verdict: 'pass',
      evidence: [{ ref: 'https://github.com/org/repo/actions/runs/5', sha256: 'b'.repeat(64) }],
    },
  };
}
