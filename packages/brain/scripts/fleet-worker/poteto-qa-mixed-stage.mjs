import { createHash } from 'node:crypto';
import { selectProtectedCase } from './poteto-qa-cases.mjs';
import author from './qa-author-contract.cjs';

const fail = reason => { throw new Error('poteto_qa_mixed_stage_' + reason); };
const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
const substantive = value => typeof value === 'string' && /[^\p{P}\s]/u.test(value);

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

function checkPlan({ identity, acceptance, stagePending }, plan) {
  const { task_id, repo, pr, base, head, criteria_sha256 } = identity;
  const { criterion, before, after } = plan;
  if (typeof task_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(task_id)
    || typeof repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(repo)
    || !Number.isSafeInteger(pr) || pr < 1 || !revision(base) || !revision(head) || base === head
    || !criteria_sha256 || criteria_sha256 !== author.criteriaDigest(acceptance)
    || !Array.isArray(stagePending) || stagePending.length !== 1 || stagePending[0] !== criterion
    || !acceptance.includes(criterion)) fail('context_invalid');

  // 合后条款可以位于中间。其余文字连同标点和空白必须逐字留在合前。
  if (Array.isArray(plan) || Object.keys(plan).length !== 3 || !substantive(before) || !substantive(after)
    || !criterion.includes(after) || criterion.indexOf(after) !== criterion.lastIndexOf(after)
    || before !== criterion.replace(after, '')) fail('plan_invalid');
  if (selectProtectedCase(repo, criterion, null, { task_id, candidate_revision: head })) fail('protected_case');
  return createHash('sha256').update(JSON.stringify([identity, acceptance, stagePending, criterion, before, after])).digest('hex');
}

export async function verifyMixedStage({ context, plan, verifyPlan, verifyBefore, readMerge, verifyAfter }) {
  const snapshot = freeze(structuredClone({ context, plan }));
  const digest = checkPlan(snapshot.context, snapshot.plan);
  const input = Object.freeze({ ...snapshot, digest });
  if (await verifyPlan(input) !== true) fail('plan_unverified');
  if (await verifyBefore(input) !== true) fail('before_unverified');

  const merge = freeze(structuredClone(await readMerge()));
  if (merge === null) return { status: 'pending_readback', digest };
  const { identity } = snapshot.context;
  if (!merge || Array.isArray(merge) || Object.keys(merge).length !== 7
    || !['repo', 'pr', 'base', 'head'].every(field => merge[field] === identity[field])
    || merge.branch !== 'main' || merge.merged !== true
    || !revision(merge.merge_sha) || merge.merge_sha === identity.base) fail('merge_invalid');
  if (await verifyAfter(Object.freeze({ ...input, merge })) !== true) fail('after_unverified');
  return { status: 'verified', digest, merge_sha: merge.merge_sha };
}
