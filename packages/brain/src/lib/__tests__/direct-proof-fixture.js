import { stepSha256 } from '../../../scripts/sync-steps-from-workspace.mjs';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

const id = '507868e0-5757-4330-9b48-50fdede319a5';
const project_id = 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
const head_sha = '73b42d3adc286f7296c184eeb8279630efe3957f';
const merge_sha = 'd3de677261837ac4ae548b28133b8c1db50d712c';
const base_sha = '13838027bed30cbae138ee990e98a33342dc464b';
const sha256 = 'a'.repeat(64);

export function directFixture() {
  const selection = codingReceipt(id).coding_pathway_selection;
  selection.actor = 'interactive-dev-skill';
  selection.acceptance = ['双版验收', '生产发布与实测'];
  const identity = { schema_version: 1, task_id: id, actor: selection.actor, repo: 'perfectuser21/cecelia',
    pr_number: 7428, pr_url: 'https://github.com/perfectuser21/cecelia/pull/7428', head_sha };
  const result = {
    coding_pathway_selection: selection,
    ship_candidate: { ...identity, stage: 'candidate', merged: false, pr_state: 'OPEN',
      evidence: [{ path: '/proof', command: 'node test', result: 'PASS', sha256, verifier: '独立验证', head_sha, base_sha }],
      dod_evidence: { 双版验收: sha256 } },
    ship_terminal: { ...identity, pr_state: 'MERGED', merge_sha, pending_criteria: ['生产发布与实测'] },
  };
  const task = { id, project_id, description: '交付', status: 'queued', claimed_by: null, task_type: 'dev',
    payload: { repo: 'cecelia', work_kind: 'coding_mutation', base_sha }, result };
  const grant = { id, base_sha, direct: { project_id, head_sha, merge_sha, pr_number: 7428 },
    snapshot: stepSha256([id, task.description, task.payload, result]) };
  const history = { authority_id: grant.authority_id, epoch: grant.epoch, owner_sha256: grant.owner_sha256,
    thread_id: grant.thread_id, supervisor_pid: grant.supervisor_pid, runtime: 'codex', client_exited: true, supervisor_exited: true, stop_requested: false,
    artifacts: [sha256], status: 'blocked', checked_at: new Date().toISOString(),
    deployment: { brain_sha: 'a'.repeat(40), deployment_id: project_id } };
  return { task, grant, history };
}
