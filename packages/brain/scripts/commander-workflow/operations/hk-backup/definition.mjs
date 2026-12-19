import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIVITY_KEY, COMPARE_MS, MIN_NONZERO_MIB, SHA256, VALIDATION_INPUT, VOLUME_BYTES, WORKFLOW_KEY } from './spec.mjs';
import { sha256 } from './verify.mjs';

const REPO = 'perfectuser21/cecelia';
const ROOT = 'packages/brain/scripts/commander-workflow/operations/hk-backup/';
const PROFILE = ROOT + 'profile.json';
const WORKFLOW = ROOT + 'workflow.json';
const isRevision = value => /^[a-f0-9]{40}$/.test(value ?? '');
const schema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const inputSchema = schema(Object.fromEntries(Object.entries(VALIDATION_INPUT).map(([key, value]) =>
  [key, { type: typeof value === 'number' ? 'integer' : 'string', const: value }])));
const outputSchema = schema({
  receipt_sha256: { type: 'string', pattern: SHA256 },
  volume_bytes: { type: 'integer', const: VOLUME_BYTES },
  nonzero_mib: { type: 'integer', minimum: MIN_NONZERO_MIB },
  compare_elapsed_ms: { type: 'integer', minimum: 0, maximum: COMPARE_MS },
});

export function backupDefinitionDocument(artifactRevision) {
  if (!isRevision(artifactRevision)) throw Error('hk_backup_artifact_revision_required');
  const bytes = readFileSync(new URL('./profile.json', import.meta.url));
  const { profile } = JSON.parse(bytes);
  const component = (file, hash) => ({ kind: 'code', repo: REPO, path: file, ref: file,
    revision: artifactRevision, version: '1.0.0', digest: 'sha256:' + hash });
  const profileComponent = component(PROFILE, sha256(bytes));
  const dependencies = Object.entries(profile.files).map(([file, hash]) => {
    const local = file.slice(ROOT.length);
    if (!file.startsWith(ROOT) || !/^[a-z-]+\.mjs$/.test(local)
      || sha256(readFileSync(new URL(local, import.meta.url))) !== hash) throw Error('hk_backup_profile_file_drift');
    return component(file, hash);
  });
  const entry = dependencies.find(dependency => dependency.path === profile.adapter);
  if (!entry) throw Error('hk_backup_profile_adapter_missing');
  const { repo, path, revision, digest } = profileComponent;
  return {
    key: WORKFLOW_KEY,
    name: 'Canvas 发布器备份卷完整比对专项维护',
    capability_id: 'dfb33785-0560-4fbe-9363-5865e89f3fcd',
    channel: 'internal',
    form: 'commander_foundation',
    version: '1.0.0',
    input_schema: inputSchema,
    output_schema: outputSchema,
    runtime: {
      kind: 'commander-foundation-v1',
      profile_ref: { repo, path, revision, digest },
      timeout_ms: 120000,
      input_schema: inputSchema,
    },
    activities: [{
      key: ACTIVITY_KEY,
      name: '核验隔离卷的完整备份比对与恢复证据',
      order: 1,
      executor_kind: 'code',
      mutation_intent: 'read_only',
      input_schema: inputSchema,
      output_schema: outputSchema,
      acceptance: [
        '固定产品源码及专用租约匹配同一个一次性只读隔离挂载。',
        '同一 25.75 GiB 隔离 fixture 基线完整比对超时，候选在 60 秒内完整逐字节一致，至少 3878 个 MiB 分块非零。',
        '恢复文件、SQLite、六项项目配额及继承一致，普通 UID 写入读回 EDQUOT。',
        '独立计时器保持 300 秒。SIGKILL 后自动解冻并实测恢复可写不超过 300000 毫秒，受控异常后也须自动解冻可写，冻结后源变更须拒绝。',
      ],
      runtime: { ...entry, transport: 'script' },
      implementation: entry,
      implementation_bindings: [profileComponent, ...dependencies.filter(dependency => dependency !== entry)],
    }],
  };
}

export function composeBackupDefinition({ artifactRevision, definitionRevision }) {
  if (!isRevision(definitionRevision)) throw Error('hk_backup_definition_revision_required');
  return {
    stage: 'compose',
    revision: 2,
    submission_id: 'hk-backup-compose:' + definitionRevision,
    output: { definition: {
      ...backupDefinitionDocument(artifactRevision),
      source: { repo: REPO, ref: WORKFLOW, revision: definitionRevision },
    } },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [artifactRevision, definitionRevision, extra] = process.argv.slice(2);
  if (extra !== undefined) throw Error('usage: node definition.mjs ARTIFACT_REVISION [DEFINITION_REVISION]');
  const output = definitionRevision === undefined ? backupDefinitionDocument(artifactRevision)
    : composeBackupDefinition({ artifactRevision, definitionRevision });
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
}
