import {describe,it,expect} from 'vitest';
import {codingPathwayMutationError,codingPathwayCandidateVerification,codingPathwayCompletionError} from '../../lib/coding-pathway-completion.js';
import { investigationRevision } from '../../lib/coding-investigation-contract.js';
import {legacyTask} from './helpers/legacy-executor-task.js';
import { codingReceipt, withLegacySelectionFields } from './helpers/coding-pathway-receipt.js';
describe('真实冻结executor.actor兼容',()=>{
 it('只读解析原schema，阶段子集有效但完整结单缺项拒绝',()=>{
  const t=legacyTask(),before=structuredClone(t);expect(codingPathwayCandidateVerification(t)).not.toBeNull();expect(codingPathwayCompletionError(t,'completed')).not.toBeNull();expect(t).toEqual(before);
  expect(codingPathwayCompletionError(legacyTask(true),'completed')).toBeNull();
 });
 it.each(['top-conflict','top-empty','claim','candidate','receipt','missing-claim','changed-dod'])('拒绝%s',mode=>{
  const t=legacyTask(true),r=t.result;
  if(mode==='top-conflict')r.coding_pathway_selection.actor='wrong';
  if(mode==='top-empty')r.coding_pathway_selection.actor='';
  if(mode==='missing-claim')t.claimed_by=null;
  if(mode==='changed-dod')r.coding_pathway_selection.acceptance.pop();
  if(mode==='claim')t.claimed_by='wrong';
  if(mode==='candidate')r.ship_candidate.actor='wrong';
  if(mode==='receipt')r.coding_pathway_verification.actor='wrong';
  expect(codingPathwayCompletionError(t,'completed')).not.toBeNull();
 });
 it('拒绝改写冻结DoD，允许同值顶层actor只读比较',()=>{
  const t=legacyTask();const selection=structuredClone(t.result.coding_pathway_selection);selection.acceptance.pop();expect(codingPathwayMutationError(t,{coding_pathway_selection:selection})).not.toBeNull();
  t.result.coding_pathway_selection.actor=t.claimed_by;expect(codingPathwayCandidateVerification(t)).not.toBeNull();
 });
});

describe('冻结历史 PLAY 字段', () => {
  it.each([false, true])('读取原 DoD 及完整凭证，保留原始 JSON（含现代字段=%s）', keepModern => {
    const task = legacyTask();
    withLegacySelectionFields(task.result, keepModern);
    const before = structuredClone(task);
    expect(codingPathwayCandidateVerification(task)).toEqual(task.result.coding_pathway_stage_verification);
    expect(codingPathwayCompletionError(task, 'completed')?.code).toBe('CODING_PATHWAY_VERIFICATION_REQUIRED');
    expect(task).toEqual(before);

    const full = legacyTask(true);
    withLegacySelectionFields(full.result, keepModern);
    const frozen = structuredClone(full);
    expect(codingPathwayCompletionError(full, 'completed')).toBeNull();
    expect(full).toEqual(frozen);
  });

  it('保持现代新登记，拒绝历史字段新登记和等值改写', () => {
    const task = legacyTask();
    const { coding_pathway_selection: modern } = codingReceipt(task.id);
    modern.source_revision = investigationRevision;
    const { coding_pathway_selection: legacy } = withLegacySelectionFields({ coding_pathway_selection: structuredClone(modern) });
    expect(codingPathwayMutationError(task, { coding_pathway_selection: legacy })?.code)
      .toBe('CODING_PATHWAY_SELECTION_IMMUTABLE');
    task.result = {};
    expect(codingPathwayMutationError(task, { coding_pathway_selection: legacy })?.code)
      .toBe('CODING_PATHWAY_SELECTION_REQUIRED');
    expect(codingPathwayMutationError(task, { coding_pathway_selection: modern })?.code)
      .toBe('CODING_PATHWAY_ACTOR_MISMATCH');
    modern.actor = task.claimed_by;
    expect(codingPathwayMutationError(task, { coding_pathway_selection: modern })).toBeNull();
  });
});
