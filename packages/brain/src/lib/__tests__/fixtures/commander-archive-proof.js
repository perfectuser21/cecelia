export function archiveProof(envelope) {
  const {task_id,run_id,protocol} = envelope;
  const identity = {task_id,run_id,nonce:'frozen-nonce',parent_session_key:'agent:work-commander:'+run_id};
  const child = '11111111-2222-4333-8444-555555555555';
  return {
    'agent-request': {...identity,protocol},
    'agent-binding': {...identity,child_run_id:child,child_session_key:'agent:skill-factory:subagent:'+child},
    'agent-terminal': {runId:child,status:'ok',endedAt:1797624000000,terminalReceipt:{runId:child}},
  };
}
