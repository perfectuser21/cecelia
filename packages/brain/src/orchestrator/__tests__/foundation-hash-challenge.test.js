import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { verifyWorkflowDelivery } from '../../../../../tests/fixtures/foundation-hash-challenge/verify.mjs';

const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const location = 'packages/brain/scripts/commander-workflow/operations/hash-challenge/';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

it('独立正式样本只绑定冻结 Workflow Skill、Activity Skill 和通用 profile', async () => {
  const definition = JSON.parse(await readFile(join(repo, location, 'workflow.json')));
  const ref = definition.runtime.profile_ref;
  expect(ref.path).toBe(location + 'profile-skill.json');
  const frozen = await readFile(join(repo, ref.path));
  const { profile, contract } = JSON.parse(frozen);
  const { workflow_skill, support_files } = profile.workflow_agent;
  expect(ref.digest).toBe('sha256:' + sha(frozen));
  expect(contract.workflow).toBe(definition.key);
  expect(contract.activities.map(activity => [activity.key, activity.runtime.executor_kind])).toEqual([['digest', 'agent']]);
  expect(definition.activities.map(activity => [activity.key, activity.executor_kind])).toEqual([['digest', 'agent']]);
  const [activity] = definition.activities;
  expect(activity.steps).toEqual([expect.objectContaining({
    key: 'verify_digest',
    implementation: activity.implementation,
    dod: expect.objectContaining({
      readback: { type: 'file', path: 'workflow-result.json', checks: ['sha256', 'native_agent_wait', 'task_and_run'] },
    }),
  })]);
  expect(profile.commander.provider).toBe('codex');
  expect(profile).not.toHaveProperty('adapter');
  expect(profile.workflow_agent).not.toHaveProperty('resource_provider');
  expect(profile.workflow_agent).not.toHaveProperty('result_verifier');
  const skillFiles = [workflow_skill, ...support_files];
  expect(Object.keys(profile.files).sort()).toEqual(skillFiles.toSorted());
  const bindings = activity.implementation_bindings.map(({ purpose, ...binding }) => binding);
  expect(bindings).toEqual([
    ...skillFiles.map(path => ({
      repo: ref.repo, revision: ref.revision, kind: 'skill', path, digest: 'sha256:' + profile.files[path],
    })),
    { ...ref, kind: 'code' },
  ]);
});

it('历史发布仍保留其固定 verifier', async () => {
  const { profile } = JSON.parse(await readFile(join(repo, location, 'profile.json')));
  const { result_verifier } = profile.workflow_agent;
  expect(profile.files[result_verifier]).toBe(sha(await readFile(join(repo, result_verifier))));
});

it('同一挑战只有在原生协作回执、子线程和摘要均吻合时通过', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'hash-verification-'));
  try {
    const base = join(runDir, 'workflow-agent');
    await mkdir(join(base, 'workspace'), { recursive: true });
    const parent = randomUUID(), child = randomUUID(), challenge = '0'.repeat(32);
    const run = { task_id: randomUUID(), run_id: randomUUID(), input: { challenge } };
    const fact = { task_id: run.task_id, run_id: run.run_id, child_thread_id: child, challenge, sha256: sha(challenge) };
    const evidence = [sha(challenge), parent, child].map((value, index) => ({ ref: ['sha256:', 'parent:', 'child:'][index] + value }));
    const result = { task_id: run.task_id, run_id: run.run_id, status: 'completed', evidence };
    const events = [
      { type: 'thread.started', thread_id: parent },
      { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'wait', sender_thread_id: parent, status: 'completed' } },
      { type: 'turn.completed' },
    ];
    const receipt = join(base, 'workspace/digest.json');
    const transcript = join(base, 'native.jsonl');
    const check = () => verifyWorkflowDelivery({ runDir, run, result });
    await writeFile(receipt, JSON.stringify(fact));
    await writeFile(transcript, events.map(event => JSON.stringify(event)).join('\n'));
    expect(await check()).toEqual({ verified: true, evidence });
    await writeFile(receipt, JSON.stringify({ ...fact, run_id: randomUUID() }));
    expect(await check()).toEqual({ verified: false });
    await writeFile(receipt, JSON.stringify({ ...fact, sha256: 'f'.repeat(64) }));
    expect(await check()).toEqual({ verified: false });
    await writeFile(receipt, JSON.stringify(fact));
    await writeFile(transcript, events.filter(e => e.type !== 'item.completed').map(e => JSON.stringify(e)).join('\n'));
    expect(await check()).toEqual({ verified: false });
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});
