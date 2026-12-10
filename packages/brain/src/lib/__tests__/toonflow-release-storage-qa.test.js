import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { readIndependentE2E } from '../poteto-independent-e2e.js';
import { verifyWorkflowTree } from '../central-toonflow-qa.js';
import { readCanvasStoragePolicy, RELEASE_STORAGE_SCOPE } from '../canvas-storage-policy.js';

const repo = 'perfectuser21/zenithjoy-toonflow';
const branch = 'cp-12100640-toonflow-release-storage';
const candidate = { repo, pr: 175, head: '2e6eff43a048f7e814c35da703f24c46eaa759f6',
  base: 'b54e25a45d97b93a1858015107273c2ef1d14f96', url: 'https://github.com/' + repo + '/pull/175' };
const workflow = '.github/workflows/serverBuild.yml';
const criterion = '独立验收：导入候选镜像前验证双站备份容量，按不可变摘要保护裁剪镜像，并在远端归档完整读回后回收旧镜像。';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

describe('release storage exact native workflow and independent QA', () => {
  it('requires both approved GitHub blobs for this branch and candidate', async () => {
    const policy = readCanvasStoragePolicy(undefined, RELEASE_STORAGE_SCOPE);
    const blobs = { [candidate.base]: policy.product.blobs[workflow].blob_sha, [candidate.head]: policy.native_regression.blob_sha };
    const read = async path => {
      const revision = path.split('?ref=')[1];
      return { type: 'file', path: workflow, sha: blobs[revision], url: 'https://api.github.com/' + path,
        html_url: 'https://github.com/' + repo + '/blob/' + revision + '/' + workflow };
    };
    expect(await verifyWorkflowTree(candidate, branch, read)).toBe(true);
    expect(await verifyWorkflowTree(candidate, 'another-branch', read)).toBe(false);
    expect(await verifyWorkflowTree({ ...candidate, pr: 176 }, branch, read)).toBe(false);
    blobs[candidate.head] = blobs[candidate.base];
    expect(await verifyWorkflowTree(candidate, branch, read)).toBe(false);
    blobs[candidate.head] = policy.native_regression.blob_sha;
    blobs[candidate.base] = 'c'.repeat(40);
    expect(await verifyWorkflowTree(candidate, branch, read)).toBe(false);
  });

  it('refuses a real QA signature unless it binds the exact external case and observed transition', () => {
    const policy = readCanvasStoragePolicy(undefined, RELEASE_STORAGE_SCOPE);
    const [{ caseId, witnessPath }] = policy.profile.cases;
    const pin = createHash('sha256').update(JSON.stringify([caseId, ['python3', '-I', '-B', '/poteto-qa-case'],
      policy.witness.blobs[witnessPath].sha256])).digest('hex');
    const selection = { acceptance: [criterion], playbook: 'feature', source_revision: 'f'.repeat(40) };
    const task = { id: '11345678-0000-4000-8000-000000000004', payload: { branch }, result: { coding_pathway_selection: selection, ship_candidate: { actor: 'dev', pr_url: candidate.url } } };
    const hash = 'd'.repeat(64);
    const base = { observation: 'exit=1', sha256: hash, case_id: caseId, case_pin: { kind: 'sha256', value: pin } };
    const head = { ...base, observation: 'exit=0' };
    const evidence = [{ criterion, input_sha256: hash, base, head }];
    function read(evidence) {
      const proof = { schema_version: 'poteto-independent-e2e/v1', ...candidate, task_id: task.id, development_run_id: null,
        development_actor: 'dev', qa_run_id: '11345678-0000-4000-8000-000000000001', qa_actor: 'separate-worker',
        playbook: selection.playbook, source_revision: selection.source_revision, verdict: 'PASS', evidence,
        codex: { base: { thread_id: '11345678-0000-4000-8000-000000000002', events_sha256: hash, verdict: 'FAIL' },
          head: { thread_id: '11345678-0000-4000-8000-000000000003', events_sha256: hash, verdict: 'PASS' } } };
      const body = Buffer.from(JSON.stringify(proof));
      task.result.independent_e2e = { body: body.toString('base64url'), signature: sign(null, body, privateKey).toString('base64url') };
      return readIndependentE2E(task, candidate, publicKey, [criterion]);
    }
    expect(read(evidence)?.verdict).toBe('PASS');
    task.payload.branch = 'drifted';
    expect(read(evidence)).toBeNull();
    task.payload.branch = branch;
    expect(read([{ ...evidence[0], base: { ...base, observation: 'exit=125' } }])).toBeNull();
    expect(read([{ ...evidence[0], head: { ...head, observation: 'exit=1' } }])).toBeNull();
    expect(read([{ ...evidence[0], base: { ...base, case_pin: { kind: 'sha256', value: hash } },
      head: { ...head, case_pin: { kind: 'sha256', value: hash } } }])).toBeNull();
    expect(read([{ criterion, pending: 'after_merge' }])).toBeNull();
  });
});
