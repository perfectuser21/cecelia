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

it('注册定义指向真实 profile 和核验器，父子 Skill 均已冻结', async () => {
  const definition = JSON.parse(await readFile(join(repo, location, 'workflow.json')));
  const frozen = await readFile(join(repo, location, 'profile.json'));
  const { profile, contract } = JSON.parse(frozen);
  const { workflow_skill, support_files, result_verifier } = profile.workflow_agent;
  expect(definition.runtime.profile_ref.digest).toBe('sha256:' + sha(frozen));
  expect(contract.workflow).toBe(definition.key);
  expect(definition.activities.map(a => [a.key, a.executor_kind])).toEqual([['digest', 'agent']]);
  const [activity] = definition.activities;
  expect(activity.steps).toEqual([expect.objectContaining({
    key: 'verify_digest', implementation: activity.implementation,
    dod: expect.objectContaining({ readback: expect.objectContaining({ checker: result_verifier }) }),
  })]);
  expect(profile.commander.provider).toBe('codex');
  expect(profile.adapter).toBeUndefined();
  expect(profile.files[result_verifier]).toBe(sha(await readFile(join(repo, result_verifier))));
  for (const path of [workflow_skill, ...support_files]) {
    expect(definition.activities[0].implementation_bindings).toContainEqual(expect.objectContaining({
      path, kind: 'skill', digest: 'sha256:' + profile.files[path],
    }));
  }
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
