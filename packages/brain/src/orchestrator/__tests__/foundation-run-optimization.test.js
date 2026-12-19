import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseFoundationProfile, validateFoundationInput } from '../../workflow-foundation/contracts.js';
import { validateDefinition } from '../../workflow-authoring/registration.js';

const repo = new URL('../../../../../', import.meta.url);
const location = 'packages/brain/scripts/commander-workflow/operations/run-optimization/';
const read = name => readFile(new URL(name, repo), 'utf8');

it('独立优化只绑定主子 Skill，发布合同和冻结摘要同源', async () => {
  const definition = JSON.parse(await read(location + 'workflow.json'));
  const { runtime, activities: [activity] } = definition;
  const ref = runtime.profile_ref;
  expect(ref.path).toBe(location + 'profile-skill.json');
  expect(definition.key).toBe('foundation_run_optimization');
  expect(validateDefinition({ ...definition, source: { ref: location + 'workflow.json', revision: ref.revision } })).toBe(true);
  const components = activity.implementation_bindings;
  expect(components.map(c => c.kind)).toEqual(['skill', 'skill', 'code']);
  const { profile, contract } = parseFoundationProfile(await read(ref.path), runtime, { payload: { components } },
    { payload: { contract: { key: definition.key }, activities: definition.activities.map(a => ({ slot_key: a.key })) } });
  expect(Object.keys(profile).sort()).toEqual(['commander', 'files', 'workflow_agent']);
  expect(profile.workflow_agent).toEqual({
    workflow_skill: '.claude/skills/foundation-run-optimization/SKILL.md',
    support_files: ['.claude/skills/foundation-run-optimization-analyze/SKILL.md'],
  });
  expect(activity.key).toBe('analyze');
  expect(activity.executor_kind).toBe('agent');
  expect(activity.implementation.path).toBe(profile.workflow_agent.support_files[0]);
  expect(activity.implementation.digest).toBe('sha256:' + profile.files[activity.implementation.path]);
  expect(activity.steps[0].implementation).toEqual(activity.implementation);
  expect(contract.activities[0].runtime.executor_kind).toBe('agent');
  expect(contract.activities[0].runtime.entry).toBe('packages/brain/scripts/commander-workflow/codex-workflow-parent.mjs');
});

it('只允许提交原流程和截止运行标识，禁止输入覆盖租户与历史样本', async () => {
  const { runtime, input_schema } = JSON.parse(await read(location + 'workflow.json'));
  expect(input_schema).toEqual(runtime.input_schema);
  const input = { workflow_id: randomUUID(), through_run_id: randomUUID() };
  expect(validateFoundationInput(runtime, input)).toEqual(input);
  for (const bad of [{}, {workflow_id: input.workflow_id}, {...input, through_run_id: 'x'},
    {...input, workflow_id: 'x'}, {...input, tenant_id: randomUUID()}, {...input, run_insights: {sample_size: 100}}]) {
    expect(() => validateFoundationInput(runtime, bad)).toThrow();
  }
});
