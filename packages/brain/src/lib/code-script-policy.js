import { verifiedSampleSql } from '../node-onboarding/sample-authority.js';

function scriptSql(alias, includeSamples) {
  if (!/^[a-z_]+$/.test(alias)) throw new Error('unsafe table alias');
  const workflow = `EXISTS (SELECT 1 FROM workflows workflow
      WHERE workflow.id::text = ${alias}.payload->>'workflow_id'
        AND workflow.status = 'active')`;
  const authority = includeSamples
    ? `CASE WHEN ${alias}.payload ? 'node_onboarding' OR ${alias}.trigger_source = 'node_onboarding'
        THEN ${verifiedSampleSql(alias)} ELSE ${workflow} END`
    : workflow;
  return `COALESCE((${alias}.task_type = 'script_run'
    AND ${alias}.payload->'runtime_requires_llm' = 'false'::jsonb
    AND COALESCE(${alias}.payload->>'requires_cortex', 'false') <> 'true'
    AND ${authority}), false)`;
}

export const workflowScriptSql = alias => scriptSql(alias, false);
export const deterministicScriptSql = alias => scriptSql(alias, true);
