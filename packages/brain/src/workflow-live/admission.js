import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { stepSha256 } from '../../scripts/sync-steps-from-workspace.mjs';
import { verifyAssemblyReadback } from '../lib/workflow-assembly-readback.js';
import { FREEZE_PROTOCOL } from '../workflow-authoring/freeze.js';
import { validateReferences } from '../workflow-authoring/registration.js';
import { requireCondition } from '../workflow-authoring/contracts.js';
import { isReader } from './executors.js';
import { contract, prepareGraph } from './graph.js';

const path = 'packages/brain/src/workflow-live/executors.js';
const sha256 = createHash('sha256').update(readFileSync(new URL('./executors.js', import.meta.url))).digest('hex');

function requireReady(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 409 });
}

function verifyVersion(row, source) {
  const { payload, source_repo, source_path, source_commit } = row;
  requireReady(payload?.registration_protocol === FREEZE_PROTOCOL && !payload.assembly_mode
    && source_repo === source.repo && source_path === source.path && source_commit === source.commit
    && payload.contract && row.contract_sha256 === stepSha256(payload.contract)
    && row.payload_sha256 === stepSha256({ source, payload }), '冻结定义或来源不符');
}

function verifyReader(activity, row) {
  const impl = activity.implementation;
  const bindings = row.payload.implementation_bindings;
  const binding = bindings?.[0];
  requireReady(activity.executor_kind === 'code' && activity.mutation_intent === 'none'
    && isReader(activity.reader) && !activity.semantic && !activity.steps?.length
    && impl.kind === 'code' && impl.path === path && impl.ref === path && impl.version === '1.0.0'
    && impl.repo === 'perfectuser21/cecelia' && impl.revision === 'contract'
    && bindings?.length === 1 && binding?.field === 'implementation' && binding.status === 'verified'
    && equal(binding.raw, impl) && binding.revision === row.source_commit
    && binding.content_sha256 === sha256 && binding.digest === 'sha256:' + sha256,
  '只读执行器或固定实现摘要不符');
}

export async function admit(db, { workflow_id, workflow_definition_version_id, input }) {
  const workflow = (await db.query(`SELECT v.*, w.key, w.version, w.capability_id
    FROM workflows w JOIN workflow_definition_versions v ON v.workflow_id=w.id AND v.id=w.current_definition_version_id
    WHERE w.id=$1 AND v.id=$2 AND w.status='active' AND w.source_repo=v.source_repo AND w.source_path=v.source_path
    FOR SHARE OF w`, [workflow_id, workflow_definition_version_id])).rows[0];
  const plan = workflow?.payload;
  const definition = plan?.contract;
  const runtime = definition?.runtime;
  requireReady(runtime?.kind === 'workflow-live-v1' && runtime.entrypoint === 'POST /api/brain/workflow-live/runs'
    && definition.source && definition.key === workflow.key && definition.version === workflow.version
    && definition.capability_id === workflow.capability_id && plan.workflow_id === workflow_id,
  '工作流未启用或当前版本不符');
  const source = { repo: definition.source.repo, path: definition.source.ref, commit: definition.source.revision };
  verifyVersion(workflow, source);
  await validateReferences(db, definition, { requireActive: true });
  if (definition.input_schema !== undefined) {
    requireCondition(contract(definition.input_schema)(input), '输入不符合工作流合同');
  }

  const { rows } = await db.query(`SELECT v.*, r.id AS reference_id, r.slot_key, r.sequence_no, a.contract
    FROM workflow_activity_refs r
    JOIN activities a ON a.id=r.activity_id AND a.workflow_id=r.workflow_id
    JOIN activity_definition_versions v ON v.activity_id=a.id AND v.id=r.activity_definition_version_id
    JOIN activity_version_builds b ON b.activity_id=a.id AND b.build_id=v.id
    JOIN activity_release_state s ON s.activity_id=a.id AND s.production_version_id=b.activity_version_id
    WHERE r.workflow_id=$1 AND r.active AND a.status='active' AND a.executor_kind='code'
      AND a.current_definition_version_id=v.id AND a.contract_sha256=v.contract_sha256
    ORDER BY r.sequence_no FOR SHARE OF r,a,s`, [workflow_id]);
  requireReady(rows.length === definition.activities.length && rows.length === plan.activities?.length,
    '活动未启用或生产版本不符');
  const activities = rows.map((row, i) => {
    const activity = definition.activities[i];
    const slot = plan.activities[i];
    verifyVersion(row, source);
    const expected = { ...activity, workflow_authoring: { workflow_key: definition.key, source: definition.source, runtime } };
    requireReady(slot?.reference_id === row.reference_id && row.slot_key === activity.key && slot.slot_key === activity.key
      && row.sequence_no === i + 1 && slot.sequence_no === i + 1 && slot.activity_version_id === row.id
      && slot.activity_id === row.activity_id && row.payload.activity_id === row.activity_id
      && equal(row.contract, expected) && equal(row.payload.contract, expected), '活动引用或合同不符');
    verifyReader(activity, row);
    return { ...activity, activity_id: row.activity_id, activity_version_id: row.id };
  });
  try {
    await verifyAssemblyReadback(db, workflow_id, plan.activities);
  } catch (error) {
    if (error.code) throw error;
    throw Object.assign(error, { status: 409 });
  }
  prepareGraph(activities, runtime.ends, input);
  return { activities, ends: runtime.ends, input };
}
