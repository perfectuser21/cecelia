import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { codingStageReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import authority from './qa-author-contract.cjs';
import { liveQaStageContext } from './poteto-qa-issuer.mjs';
import { createRegistrarHandler, createStageRegistration } from './poteto-qa-registrar-service.mjs';
import { createPotetoQaStageStore, stageReviewSchema } from './poteto-qa-stage-store.mjs';
import { submitStageApproval } from './poteto-qa-stage-submit.mjs';

async function withRegistrar(registerCases, registerStage, test) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-stage-socket-'));
  const socketPath = path.join(dir, 'qa.sock');
  const server = http.createServer(createRegistrarHandler(registerCases, registerStage));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await test(socketPath);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function post(socketPath, route, input) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: route, method: 'POST' }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify(input));
  });
}

it('在现有 Unix 登记 socket 上将评审封包交给阶段登记，并保留补件路由', async () => {
  await withRegistrar(
    input => ({ case: input }),
    input => ({ stage: input }),
    async socketPath => {
      const input = { body: 'fixture-body', signature: 'fixture-signature' };
      await expect(post(socketPath, '/v1/register', input))
        .resolves.toEqual({ status: 200, body: { case: input } });
      await expect(post(socketPath, '/v1/stage', input))
        .resolves.toEqual({ status: 200, body: { stage: input } });
    },
  );
});

it('阶段登记 socket 只接受现役独立评审人对当前候选且尚无合前用例的签名', async () => {
  const taskId = randomUUID();
  const result = codingStageReceipt(taskId);
  const { ship_candidate: candidate, coding_pathway_selection: selection,
    coding_pathway_stage_verification: stage } = result;
  const now = Date.now();
  candidate.recorded_at = new Date(now - 5000).toISOString();
  const task = { id: taskId, status: 'in_progress', task_type: 'dev', executor_kind: 'headed-session',
    claimed_by: candidate.actor, payload: { repo: 'cecelia', headed_manual: 'true', work_kind: 'coding_mutation',
      branch: 'cp-original', routing_receipt_id: randomUUID(), base_sha: 'f'.repeat(40) }, result };
  const identity = { task_id: taskId, repo: candidate.repo, pr: candidate.pr_number, base: 'b'.repeat(40),
    head: candidate.head_sha, criteria_sha256: authority.criteriaDigest(selection.acceptance) };
  const pull = { ...identity, state: 'OPEN', merged: false, base_ref: 'refs/heads/main', head_ref: task.payload.branch };
  const ledger = { readTask: async id => id === taskId ? task : null, readPullRequest: async () => pull };
  const keys = generateKeyPairSync('ed25519');
  const outsider = generateKeyPairSync('ed25519');
  const reviewer = 'poteto:independent-reviewer';
  const initial = { schema_version: stageReviewSchema, ...identity, development_actor: candidate.actor,
    development_run_id: null, pending_criteria: stage.pending_criteria, review_thread_id: randomUUID(),
    reviewer, issued_at: new Date(now).toISOString() };
  const signed = (fields = {}, privateKey = keys.privateKey) => {
    const bytes = Buffer.from(JSON.stringify({ ...initial, ...fields }));
    return { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
  };
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-stage-registry-')));
  try {
    const store = createPotetoQaStageStore({ root: path.join(directory, 'stage'), publicKey: keys.publicKey,
      ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false, now: () => now });
    const context = liveQaStageContext(task, identity, pull);
    let hasPreMergeCase = true;
    const operation = createStageRegistration({ ledger, publicKey: keys.publicKey, store, reviewer,
      ensureActive() {}, readCase: () => hasPreMergeCase });
    await withRegistrar(undefined, operation, async socketPath => {
      const acknowledged = signed();
      await expect(post(socketPath, '/v1/stage', acknowledged)).resolves.toMatchObject({ status: 409 });
      await expect(submitStageApproval(acknowledged, socketPath))
        .rejects.toThrow('qa_stage_submit_rejected');
      hasPreMergeCase = false;
      for (const invalid of [
        signed({}, outsider.privateKey), signed({ reviewer: candidate.actor }),
        signed({ issued_at: new Date(now - 6000).toISOString() }),
        signed({ head: 'c'.repeat(40) }), signed({ task_id: randomUUID() }),
        signed({ pending_criteria: selection.acceptance }),
      ]) {
        await expect(post(socketPath, '/v1/stage', invalid)).resolves.toMatchObject({ status: 409 });
      }
      expect(store.read(context)).toBeNull();
      const receipt = await submitStageApproval(acknowledged, socketPath);
      expect(store.read(context)).toMatchObject({ ...receipt, pending_criteria: stage.pending_criteria });
      await expect(submitStageApproval(acknowledged, socketPath)).resolves.toEqual(receipt);
      await expect(post(socketPath, '/v1/stage', signed({ review_thread_id: randomUUID() })))
        .resolves.toMatchObject({ status: 409 });
    });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it('送件客户端拒绝与所发封包不同的回执摘要', async () => {
  await withRegistrar(undefined, () => ({ receipt_sha256: '0'.repeat(64) }), async socketPath => {
    await expect(submitStageApproval({
      body: Buffer.from('{}').toString('base64url'), signature: 'a'.repeat(86),
    }, socketPath)).rejects.toThrow('qa_stage_submit_registration_unconfirmed');
  });
});

it('真实 Unix 登记服务忙时向阶段作者返回可有界重试的错误', async () => {
  let entered, release;
  const active = new Promise(resolve => { entered = resolve; });
  const finish = new Promise(resolve => { release = resolve; });
  await withRegistrar(async () => { entered(); await finish; return {}; }, () => {
    throw Error('busy request must not run');
  }, async socketPath => {
    const other = post(socketPath, '/v1/register', {});
    try {
      await active;
      await expect(submitStageApproval({
        body: Buffer.from('{}').toString('base64url'), signature: 'a'.repeat(86),
      }, socketPath)).rejects.toThrow('qa_stage_submit_unavailable');
    } finally { release(); await other; }
  });
});
