import { CODING_MUTATION_TASK_TYPES } from './task-type-registry.js';

const revision = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const play = /^[a-z][a-z0-9-]{0,63}$/;
const hasText = value => typeof value === 'string' && Boolean(value.trim());

const nonblank = value => `jsonb_typeof(${value}) = 'string' AND (${value} #>> '{}') ~ '[^[:space:]]'`;

function arrayEvery(column, test) {
  return `CASE WHEN jsonb_typeof(${column}) = 'array' THEN jsonb_array_length(${column}) > 0
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${column}) AS item(value)
      WHERE (${test}) IS DISTINCT FROM TRUE) ELSE FALSE END`;
}

const acceptance = "selection.code->'acceptance'";
const evidence = "verification->'evidence'";
const selectionSql = `jsonb_typeof(selection.code->'playbook') = 'string'
  AND (selection.code->>'playbook') ~ '${play.source}'
  AND jsonb_typeof(selection.code->'source_revision') = 'string'
  AND (selection.code->>'source_revision') ~ '${revision.source}'
  AND ${nonblank("selection.code->'intent'")}
  AND ${nonblank("selection.code->'actor'")}
  AND ${arrayEvery(acceptance, nonblank('item.value'))}`;
const verificationSql = `verification->>'task_id' = tasks.id::text
  AND verification->>'verdict' = 'pass'
  AND verification->'playbook' = selection.code->'playbook'
  AND verification->'source_revision' = selection.code->'source_revision'
  AND ${arrayEvery(evidence, `${nonblank("item.value->'ref'")}
      AND jsonb_typeof(item.value->'sha256') = 'string'
      AND (item.value->>'sha256') ~ '${digest.source}'`)}`;

export const CODING_PATHWAY_COMPLETION_SQL = `(
  (task_type NOT IN (${CODING_MUTATION_TASK_TYPES.map(type => `'${type}'`).join(', ')})
    AND payload->>'work_kind' IS DISTINCT FROM 'coding_mutation')
  OR EXISTS (
    SELECT 1 FROM (SELECT tasks.result->'coding_pathway_selection' AS code,
                          tasks.result->'coding_pathway_verification' AS verification) AS selection
    WHERE ${selectionSql} AND ${verificationSql}
  )
)`;

function validSelection(selection) {
  return typeof selection?.playbook === 'string' && play.test(selection.playbook)
    && typeof selection.source_revision === 'string' && revision.test(selection.source_revision)
    && hasText(selection.intent) && hasText(selection.actor)
    && Array.isArray(selection.acceptance) && selection.acceptance.length > 0
    && selection.acceptance.every(hasText);
}

function validEvidence(evidence) {
  return hasText(evidence?.ref)
    && typeof evidence.sha256 === 'string' && digest.test(evidence.sha256);
}

export function codingPathwayCompletionError(task) {
  if (!CODING_MUTATION_TASK_TYPES.includes(task.task_type)
    && task.payload?.work_kind !== 'coding_mutation') return null;

  const { coding_pathway_selection: selection, coding_pathway_verification: verification } = task.result ?? {};
  if (!validSelection(selection)) {
    return { code: 'CODING_PATHWAY_SELECTION_REQUIRED', error: '开发任务完成前须在原单登记 Poteto PLAY、版本和验收标准' };
  }
  if (!task.id || verification?.task_id !== task.id || verification.verdict !== 'pass'
    || verification.playbook !== selection.playbook || verification.source_revision !== selection.source_revision
    || !Array.isArray(verification.evidence) || verification.evidence.length === 0
    || !verification.evidence.every(validEvidence)) {
    return { code: 'CODING_PATHWAY_VERIFICATION_REQUIRED', error: '开发任务完成前须保存与原单及同一 PLAY 版本绑定的验收凭证' };
  }
  return null;
}
