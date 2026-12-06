import { createHash } from 'node:crypto';

const policyBody = {
  id: 'toonflow-text-mashup-v1',
  registry: 'zenithjoy-toonflow',
  repo: 'perfectuser21/zenithjoy-toonflow',
  scope: 'toonflow_managed_coding',
  protectedPaths: Object.freeze([
    'apps/server/src/router.ts',
    'apps/server/src/utils/multiTenant/runtime.ts',
    'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts',
  ]),
  paths: Object.freeze([
    'apps/server/src/app.ts', 'apps/server/src/router.ts', 'apps/server/src/routes/ai/media/generate.ts',
    'apps/server/src/routes/ai/media/voiceClone/list.ts', 'apps/server/src/routes/ai/media/voiceClone/synthesize.ts',
    'apps/server/src/routes/mashup/materials/save.ts', 'apps/server/src/routes/mashup/runs/candidates.ts',
    'apps/server/src/routes/mashup/runs/create.ts', 'apps/server/src/routes/mashup/runs/render.ts',
    'apps/server/src/routes/multiTenant/voiceClone/save.ts', 'apps/server/src/utils.ts',
    'apps/server/src/utils/media/generation.ts', 'apps/server/src/utils/media/provider.ts',
    'apps/server/src/utils/media/schemas.ts', 'apps/server/src/utils/media/scriptMashup.test.ts',
    'apps/server/src/utils/media/scriptMashup.ts', 'apps/server/src/utils/media/tasks.ts',
    'apps/server/src/utils/multiTenant/mashupMaterials.ts', 'apps/server/src/utils/multiTenant/runtime.ts',
    'apps/server/src/utils/plugins/initialize.ts', 'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts',
    'apps/server/src/utils/voiceClone.ts', 'apps/server/src/utils/workspace/index.ts', 'bun.lock',
    'packages/multiTenant/auth/namedPlatformAdmin.test.ts', 'packages/multiTenant/db/index.ts',
    'packages/multiTenant/db/migrateMashupMaterials.ts', 'packages/multiTenant/db/mysql.ts',
    'packages/multiTenant/db/schema.ts', 'packages/multiTenant/db/sqlite.ts', 'packages/nodeScaffold/src/nodeAi.ts',
    'packages/nodeScaffold/src/nodeAsr.ts', 'packages/nodeScaffold/src/values.ts', 'packages/nodeShared/package.json',
    'packages/nodeShared/src/contentRevision.ts', 'packages/nodeShared/src/videoProcessing.ts',
    'packages/nodes/audioGenerationNode/package.json', 'packages/nodes/audioGenerationNode/src/scriptVoicePreview.ts',
    'packages/nodes/scriptEditorNode/package.json', 'packages/nodes/scriptEditorNode/readme.md',
    'packages/nodes/scriptEditorNode/src/index.vue', 'packages/nodes/scriptEditorNode/src/scriptDocument.ts',
    'packages/nodes/scriptEditorNode/src/scriptVoicePanel.vue', 'packages/nodes/scriptEditorNode/tsconfig.json',
    'packages/nodes/scriptEditorNode/vite.config.ts', 'packages/nodes/videoNode/src/components/videoActions.vue',
    'packages/nodes/videoNode/src/index.vue', 'packages/providers/index.ts', 'packages/providers/package.json',
    'packages/providers/src/media/volcengine.ts', 'packages/providers/src/media/volcengineTts.ts',
    'packages/providers/types.d.ts', 'packages/toolScaffold/src/runtime.ts',
  ].sort()),
};

const policy = Object.freeze({
  ...policyBody,
  digest: createHash('sha256').update(JSON.stringify(policyBody)).digest('hex'),
});

export const TOONFLOW_PROTECTED_DELIVERY_POLICY = policy;

export function toonflowProtectedDeliveryRoutingEvidence(profileId) {
  if (profileId == null) return null;
  if (profileId !== policy.id) {
    throw Object.assign(new Error('toonflow_protected_delivery_profile_invalid'), {
      code: 'toonflow_protected_delivery_profile_invalid',
    });
  }
  return Object.freeze({ id: policy.id, policy_digest: policy.digest });
}

export function matchesToonflowProtectedDelivery(context, paths, tree, protectedPaths) {
  const { task, route, candidate } = context ?? {};
  const receipt = task?.payload?.routing_receipt_id;
  if (!/^[0-9a-f-]{36}$/.test(receipt ?? '') || !/^[a-f0-9]{40}$/.test(tree ?? '')
    || task?.status !== 'in_progress' || task?.executor_kind !== 'external-worker' || !task?.claimed_by
    || candidate?.task_id !== task?.id || candidate?.actor !== task?.claimed_by || candidate?.repo !== policy.repo
    || candidate?.run_id !== task?.payload?.current_run_id
    || candidate?.head_sha === task?.payload?.base_sha
    || route?.receipt_id !== receipt || route?.payload_receipt_id !== receipt
    || route?.repo !== policy.registry || route?.payload_repo !== policy.registry
    || route?.payload_base_repo !== policy.repo || route?.payload_base_ref !== 'refs/heads/master'
    || route?.payload_base_sha !== task?.payload?.base_sha || route?.payload_branch !== task?.payload?.branch
    || route?.pipeline !== 'agent_development'
    || JSON.stringify(route?.map_scope) !== JSON.stringify([policy.scope])
    || JSON.stringify(task?.payload?.map_scope) !== JSON.stringify([policy.scope])
    || route?.evidence?.protected_delivery_profile?.id !== policy.id
    || route?.evidence?.protected_delivery_profile?.policy_digest !== policy.digest) return false;
  return paths.length > 0 && protectedPaths.length > 0
    && paths.every(path => policy.paths.includes(path))
    && protectedPaths.every(path => policy.protectedPaths.includes(path));
}
