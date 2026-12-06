const policy = Object.freeze({
  taskId: 'f8200cb1-4337-4c5f-b195-84318f51aced',
  runId: 'd40ebc0f-e2d5-4e7c-baf3-5042e9886c74',
  receiptId: '1f8f15ca-c96c-4d77-a73e-8cb37a3764a3',
  owner: 'brain-tick-8',
  registry: 'zenithjoy-toonflow',
  repo: 'perfectuser21/zenithjoy-toonflow',
  branch: 'cp-12060725-toonflow-mashup-integration',
  base: '30afc6023ed9e06ee9b7041ab5167398e429bb7b',
  head: 'de6bf26991226ca244e1c8259c6da5dff6538773',
  tree: '6de3eee98c30d4213bd38a582e374bc025c1d3c4',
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
});

export const TOONFLOW_PROTECTED_DELIVERY_POLICY = policy;

export function matchesToonflowProtectedDelivery(context, paths, tree, protectedPaths) {
  const { task, route, candidate } = context ?? {};
  if (task?.id !== policy.taskId || task?.claimed_by !== policy.owner
    || task?.payload?.current_run_id !== policy.runId || task?.payload?.routing_receipt_id !== policy.receiptId
    || task?.payload?.repo !== policy.registry || task?.payload?.base_repo !== policy.repo
    || task?.payload?.base_ref !== 'refs/heads/master' || task?.payload?.branch !== policy.branch
    || task?.payload?.base_sha !== policy.base || candidate?.head_sha !== policy.head
    || candidate?.task_id !== policy.taskId || candidate?.actor !== policy.owner || candidate?.repo !== policy.repo
    || route?.receipt_id !== policy.receiptId || route?.payload_receipt_id !== policy.receiptId
    || route?.repo !== policy.registry || route?.payload_repo !== policy.registry
    || route?.payload_base_repo !== policy.repo || route?.payload_base_ref !== 'refs/heads/master'
    || route?.payload_base_sha !== policy.base || route?.payload_branch !== policy.branch
    || route?.pipeline !== 'agent_development'
    || JSON.stringify(route?.map_scope) !== JSON.stringify([policy.scope])
    || JSON.stringify(task.payload.map_scope) !== JSON.stringify([policy.scope]) || tree !== policy.tree) return false;
  return JSON.stringify(paths) === JSON.stringify(policy.paths)
    && JSON.stringify(protectedPaths) === JSON.stringify(policy.protectedPaths);
}
