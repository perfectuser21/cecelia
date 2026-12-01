export const AUDIO_PLAN_ROUTING_VERSION = 'audio-source-planned-v1';
export const AUDIO_SOURCE_ACTOR = 'openmausbot-cecelia-infra-audio-source-6c38502a';

export const AUDIO_PLANNED_SOURCE = Object.freeze({
  protocol: 'canvas-audio-source-v1',
  scope_key: 'toonflow-audio',
  repo: 'perfectuser21/zenithjoy-toonflow',
  baseline: {
    revision: '3d78ec80b2810be4bf32fb23e9279b3944066828',
    tree: 'c40bcdc05083636501001ff0012d9b87285e7c9d',
  },
  maintainer: {
    task_id: 'c31e9253-f902-4770-a972-6349f3fc1cce',
    project_id: 'c6419fcf-a99c-4f7e-bb9b-53287ef30c75',
    actor: AUDIO_SOURCE_ACTOR,
  },
  product: {
    project_id: 'ef2f820d-c869-42b9-adbf-fbea9598313a',
    executor_id: 'c3c68450-b6cc-40db-9d1d-dca26f7e0bd5',
    proposed_actor: 'openmausbot-zenithjoy-product-rd-audio-8fbf39eb',
  },
  binding: {
    area_id: '708dab3c-f097-4e68-b0a5-d771426c50ed',
    value_stream_id: '1489c4e5-7806-4152-a091-b7d32e202ce7',
    capability_id: '24504f18-bea5-4c36-a663-4c94c9baeee2',
    capability_code: 'video_editing',
  },
  paths: [
    {
      kind: 'existing_blob',
      path: 'packages/nodes/videoNode/src/components/videoActions.vue',
      blob: '1a3b09d81fab8b9096aac05825b68e028e487fac',
      sha256: 'e635b4a998eef0c8866a3e3776923afdc2019e1a309928ed4c128eff94f96ac9',
    },
    {
      kind: 'existing_blob',
      path: 'apps/server/src/utils/multiTenant/runtime.ts',
      blob: '1e0ab3a64b4fefb3a80acb85b1d2ee986626ad02',
      sha256: '6fc6cf927d6a82c52e191ef6e3afbdfa0c582070843e441c3959f405ca96001a',
    },
    { kind: 'planned_path', path: 'apps/server/src/routes/ffmpeg/separateAudio.ts' },
    { kind: 'planned_path', path: 'apps/server/src/utils/media/separateAudio.ts' },
    {
      kind: 'existing_blob',
      path: '.github/workflows/serverBuild.yml',
      blob: 'f7cbc51b70fe3489af76d44f13c9b8ee4c9e2a80',
      sha256: 'ccf8c5b5d50bd9f3081846e1a9c11f346c41d6d764cd0a0785901c2af5673d19',
    },
  ],
  contract: {
    fields: ['directory', 'source', 'operationId', 'operation'],
    operations: ['extractAudio', 'separate'],
    max_source_seconds: 120,
    output_paths: 'server_generated',
    execute_status: 403,
  },
});
