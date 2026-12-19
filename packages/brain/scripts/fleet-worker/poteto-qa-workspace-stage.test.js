import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { fixture, hash, native } from './qa-authored-delivery-fixture.js';
import { liveQaStageContext } from './poteto-qa-issuer.mjs';
import { createStageRegistration, createRegistrationReplay } from './poteto-qa-registrar-service.mjs';
import { reviewAndReadQaStage } from './poteto-qa-stage-review.mjs';
import { createPotetoQaStageStore } from './poteto-qa-stage-store.mjs';

it('Workspace 有头候选只允许当前独立签名批准的分期，补件重放不得占用后置项', async () => {
  const { task, pin, pull, options, reviewKeys, root, criterion } = fixture({ headed: true, workspace: true });
  const { ledger, readCase } = options;
  const reviewer = 'independent:stages';
  const publicKey = reviewKeys.publicKey;
  const store = createPotetoQaStageStore({ root: path.join(fs.realpathSync(root), 'stage'), publicKey,
    ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false });
  const original = liveQaStageContext(task, pin, pull);
  const stage = task.result.coding_pathway_stage_verification;
  const extra = { criterion: stage.pending_criteria.shift(), ref: '/fixture/checks.json', sha256: '7'.repeat(64) };
  stage.evidence.push(extra);
  task.result.ship_candidate.evidence.push({ path: extra.ref, sha256: extra.sha256 });
  const context = liveQaStageContext(task, pin, pull);
  expect(context.stagePending).toEqual(original.stagePending.slice(1));
  const journal = { read: vi.fn(() => { throw Error('unexpected_workspace_journal'); }) };
  const registerStage = createStageRegistration({ journal, ledger, publicKey, store, reviewer, readCase, ensureActive() {} });
  const runAsQa = vi.fn();
  const replay = createRegistrationReplay({ journal, cfg: { after_merge: [] }, ledger, stageStore: store, runAsQa });
  const request = { ...pin, proposals: [{ criterion }] };
  await expect(replay(request)).rejects.toThrow('qa_registrar_stage_delivery_unsupported');
  const readStageApproval = ctx => store.read(ctx);
  const approve = submit => reviewAndReadQaStage(context, {
    intent: task.result.coding_pathway_selection.intent, reviewer, reviewKey: reviewKeys.privateKey,
    readCase, readStageApproval, registerStage: submit,
    runJudge: async prompt => {
      const { eligible, input_sha256 } = JSON.parse(prompt);
      return { stdin_sha256: hash(prompt), stdout: native({ pending_criteria: eligible, input_sha256 }) };
    },
  });
  await expect(approve(e => registerStage({ ...e, signature: 'A'.repeat(86) }))).rejects.toThrow();
  pull.head_ref = 'cp-wrong';
  await expect(approve(registerStage)).rejects.toThrow();
  pull.head_ref = task.payload.branch;
  expect(store.read(context)).toBeNull();
  const receipt = await approve(registerStage);
  expect(receipt.pending_criteria).toEqual(context.stagePending);
  await expect(replay({ ...request, proposals: [{ criterion: context.stagePending[0] }] }))
    .rejects.toThrow('qa_registrar_post_merge_reserved');
  expect(runAsQa).not.toHaveBeenCalled();
  await replay(request);
  expect(runAsQa).toHaveBeenCalledTimes(1);
  expect(runAsQa).toHaveBeenCalledWith(request);
  expect(journal.read).not.toHaveBeenCalled();
});
