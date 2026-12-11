import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { liveAgentsReceiptSchema } from './poteto-qa-live-agents-receipt.mjs';
import { createLiveAgentsProbe, liveAgentsCriterion, liveAgentsCriterionDigest } from './poteto-qa-live-agents-probe.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const challenge = 'c'.repeat(64);
const context = { repo: 'perfectuser21/cecelia', pr: 7231,
  task_id: 'ff58558a-6228-75e7-52ac-057f3e4b3d22', base, head,
  qa_run_id: '80d29014-b94f-d30d-9de4-9b0427cd3c52', criterion_sha256: liveAgentsCriterionDigest };
const recordedAt = '2026-12-11T00:00:00.000Z';
const issuedAt = '2026-12-11T00:00:01.000Z';
const otherCriterion = '调用需要内部鉴权';

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const upstream = { response_sha256: challenge, session_id_sha256: 'd'.repeat(64), cleanup_status: 'deleted' };
  const bytes = Buffer.from(JSON.stringify({ ...context, challenge_sha256: challenge,
    schema_version: liveAgentsReceiptSchema, issued_at: issuedAt,
    base_observation: { revision: base, http_status: 404 },
    candidate_observation: { ...upstream, revision: head, http_status: 200, provider: 'openai-agents-api' },
    upstream_observation: upstream,
  }));
  const envelope = { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
  const offline = vi.fn(async ({ criteria, ...binding }) => ({ ...binding, observations: criteria.map(({ criterion }) => ({ criterion })) }));
  const probe = () => createLiveAgentsProbe({ envelope, context, publicKey, challengeDigest: challenge,
    candidateRecordedAt: recordedAt, now: () => Date.parse(issuedAt), offline });
  return { publicKey, envelope, probe, offline };
}

const request = (revision, criteria = [otherCriterion, liveAgentsCriterion]) => ({
  repo: context.repo, task_id: context.task_id, revision, candidate_revision: head, qa_run_id: context.qa_run_id,
  stdin: 'fixed', stdin_sha256: 'e'.repeat(64), criteria: criteria.map(criterion => ({ criterion })),
});

it('将同一签名回执的基线和候选观察放回原冻结顺序，其余判据仍执行断网探针', async () => {
  const { probe, offline } = fixture();
  const merged = probe();
  const [before, after] = await Promise.all([merged(request(base)), merged(request(head))]);
  expect(offline.mock.calls.every(([input]) => input.criteria.map(x => x.criterion).join() === otherCriterion)).toBe(true);
  expect(before.observations.map(x => x.criterion)).toEqual([otherCriterion, liveAgentsCriterion]);
  const a = before.observations[1], b = after.observations[1];
  expect([a.passed, b.passed]).toEqual([false, true]);
  expect(a.case_pin).toEqual(b.case_pin);
  expect(a.case_id).toBe(b.case_id);
  expect(JSON.parse(b.bytes.toString()).receipt_sha256).toBe(b.case_pin.value);
});

it('运行身份或修订变化时拒绝使用签名回执', async () => {
  const { probe, offline } = fixture();
  await expect(probe()(request('f'.repeat(40)))).rejects.toThrow('poteto_qa_live_agents_probe_binding_invalid');
  expect(offline).not.toHaveBeenCalled();
});

it('只有直播判据时不调用断网探针', async () => {
  const { probe, offline } = fixture();
  const result = await probe()(request(head, [liveAgentsCriterion]));
  expect(result.observations).toHaveLength(1);
  expect(offline).not.toHaveBeenCalled();
});
