import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { centralFixture } from '../../__tests__/fixtures/central-workflow.js';
import { loadCentralPlans } from '../central-workflow-contracts.js';
import { storeActivityContracts } from '../activity-contract-store.js';

const load = ({ registration, revision, readArtifact }) => loadCentralPlans([registration], revision, { readArtifact });

function resealContract({ document, files, workflow, bundle, seal }) {
  const bytes = Buffer.from(JSON.stringify(document));
  const { path } = workflow.contract_source;
  files.set(path, bytes);
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  workflow.contract_source.digest = digest;
  bundle.components.find(b => b.path === path).digest = digest;
  seal();
}

it('同版档案、索引、支持文件和活动实现均入定义，原包和独立核验文件不变', async () => {
  const f = centralFixture();
  const before = JSON.stringify(f.bundle);
  const readArtifact = vi.fn(f.readArtifact);
  const options = { readArtifact };
  const [plan] = await loadCentralPlans([f.registration], f.revision, options);
  const [item] = plan.activities;
  const { from, ...activity } = item.activity;
  expect(from).toBe(f.key);
  expect(item).toMatchObject({ source_ref: null, sequence_no: 1, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(plan.contract).toEqual({ ...f.document, source_repo: f.registration.source_repo,
    runtime: f.workflow.runtime, activities: [activity] });
  const bindings = item.bindings.filter(b => b.kind !== 'raw');
  expect(bindings).toHaveLength(1 + f.workflow.definition_bindings.length);
  const [method, ...host] = bindings;
  const { skill_name, skill_version, skill_path } = f.workflow.activities[0];
  expect(method).toMatchObject({ name: skill_name, version: skill_version, path: skill_path });
  expect(method.purpose).toBeUndefined();
  expect(host.map(b => b.path)).toEqual(f.workflow.definition_bindings.map(b => b.path));
  for (const b of bindings) {
    expect(b).toMatchObject({ status: 'verified', revision: f.revision,
      raw: activity.implementation_bindings[b.index], content_sha256: createHash('sha256').update(f.files.get(b.path)).digest('hex') });
    if (b !== method) expect(b.purpose).toBe('foundation_host');
    if (b.kind === 'skill') {
      expect(b.resolved_source).toEqual({ repo: b.repo, revision: f.revision, path: 'business-skills/zenithjoy/' + b.path });
      expect(b.raw.resolved_source).toEqual(b.resolved_source);
    } else expect(b.resolved_source).toBeUndefined();
  }
  expect(await loadCentralPlans([f.registration], f.revision, options)).toEqual([plan]);
  expect(readArtifact).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.bundle)).toBe(before);
});

it('拒绝未固定的来源和重复登记，退役项不触发下载', async () => {
  const { registration: w, revision } = centralFixture();
  const readArtifact = vi.fn();
  const run = (rows, version = revision) => loadCentralPlans(rows, version, { readArtifact });
  await expect(run([w], 'main')).rejects.toMatchObject({ code: 'CENTRAL_CONTRACT_REVISION' });
  await expect(run([w, w])).rejects.toMatchObject({ code: 'CENTRAL_CONTRACT_DUPLICATE' });
  for (const patch of [{ source_path: 'other.json' }, { source_repo: 'other/repo' }, { source_workflow: 'other' },
    { source_capability: 'other' }, { capability_id: null }, { capability_code: '' }]) {
    await expect(run([{ ...w, ...patch }])).rejects.toMatchObject({ code: 'CENTRAL_CONTRACT_REGISTRATION' });
  }
  await expect(run([{ ...w, status: 'retired' }])).resolves.toEqual([]);
  expect(readArtifact).not.toHaveBeenCalled();
});

it.each([
  ['能力', 'OWNER', d => { d.capability = 'another'; }],
  ['槽位顺序', 'ACTIVITY', (_, a) => { a.order = 2; }],
  ['活动版本', 'METHOD', (_, a) => { a.version = '9.9.9'; }],
  ['步骤方法', 'METHOD', (_, a) => { a.steps[0].implementation.ref = 'other/SKILL.md'; }],
  ['夹带步骤绑定', 'EXTRA_BINDING', (_, a, f) => { a.steps[0].implementation_bindings = [f.workflow.definition_bindings[0]]; }],
  ['自引用', 'REFERENCE_OWNER', d => { d.activities = [{ ref: 'sample_flow.inspect' }]; }],
  ['缺少登记所有者', 'REFERENCE_OWNER', d => { d.activities = [{ ref: 'other.inspect' }]; }],
  ['引用夹带定义', 'REFERENCE', (_, a) => { a.ref = 'other.inspect'; }],
  ['档案目标', 'PROFILE', d => { d.implementation.foundation_registration.goal = '改写'; }],
  ['支持文件', 'SUPPORT', d => { d.implementation.foundation_registration.workflow_agent.support_files = []; }],
])('即使重算发布摘要也拒绝%s冲突', async (_, reason, edit) => {
  const f = centralFixture();
  edit(f.document, f.document.activities[0], f);
  resealContract(f);
  await expect(load(f)).rejects.toMatchObject({ code: 'CENTRAL_CONTRACT_' + reason });
});

it('拿锁后发现异仓已占用同一技术能力，回滚且不改动活动或引用', async () => {
  const f = centralFixture(), registration = f.registration;
  const plans = await load(f);
  const query = vi.fn(async sql => {
    if (sql.includes('source_repo IS DISTINCT FROM')) return { rows: [{ id: 'competing' }] };
    if (sql.includes('FROM workflows')) return { rows: [registration] };
    return { rows: [] };
  });
  const release = vi.fn(), pool = { connect: async () => ({ query, release }) };
  await expect(storeActivityContracts(pool, plans, f.revision, registration.source_repo))
    .rejects.toMatchObject({ code: 'WORKFLOW_SOURCE_ALREADY_OWNED', status: 409 });
  expect(query).toHaveBeenCalledWith('ROLLBACK');
  expect(query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE|COMMIT)\b/.test(sql))).toBe(false);
  expect(release).toHaveBeenCalledOnce();
});
