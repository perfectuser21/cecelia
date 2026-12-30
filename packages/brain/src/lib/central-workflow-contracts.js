import { isDeepStrictEqual as same } from 'node:util';
import { stepSha256 } from '../../scripts/sync-steps-from-workspace.mjs';
import { parseFoundationProfile, validateFoundationRuntime } from '../workflow-foundation/contracts.js';
import { CENTRAL_REPO, centralContractPath, centralReferencedActivities, readCentralBinding, readCentralWorkflow } from './central-workflow-bundle.js';
import { validateImplementationBindings } from './implementation-bindings.js';
import { load as loadYaml } from './yaml-compat.js';

const KEY = /^[a-z][a-z0-9_]{0,99}$/;
const validKey = value => typeof value === 'string' && KEY.test(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function check(condition, reason) {
  if (!condition) {
    const code = 'CENTRAL_CONTRACT_' + reason;
    throw Object.assign(Error(code), { code, status: 422 });
  }
}

function validateRegistration(row) {
  check(nonempty(row.id) && nonempty(row.capability_id) && nonempty(row.capability_code)
    && validKey(row.key) && row.source_capability === row.key && row.source_repo === CENTRAL_REPO
    && row.source_workflow === row.key.replaceAll('_', '-')
    && row.source_path === centralContractPath(row.key), 'REGISTRATION');
}

function skillSupport(files, path, declared, identity) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(files.get(path)?.toString('utf8'));
  const metadata = front && loadYaml(front[1])?.metadata;
  const support = metadata?.support_files ?? [];
  check(metadata && Object.entries(identity).every(([key, value]) => nonempty(value) && metadata[key] === value)
    && Array.isArray(support) && new Set(support).size === support.length, 'SKILL_METADATA');
  declared.add(path);
  for (const file of support) {
    check(typeof file === 'string' && file.startsWith(path.slice(0, -'SKILL.md'.length) + 'references/'), 'SUPPORT');
    declared.add(file);
  }
  return support;
}

function verifyProfile({ bundle, workflow: w, document: doc, files }, slots) {
  const { profile_ref: ref, ...runtime } = validateFoundationRuntime(w.runtime);
  const reg = doc.implementation?.foundation_registration, agent = reg?.workflow_agent;
  check(same(doc.runtime, runtime) && reg?.protocol === runtime.kind && reg.profile === ref.path
    && ref.repo === CENTRAL_REPO && ref.revision === bundle.revision && nonempty(reg.goal) && nonempty(reg.model)
    && agent?.workflow_skill === w.workflow_skill?.path && w.workflow_skill?.version === w.version
    && agent?.workflow_skill?.endsWith('/' + w.workflow_skill.name + '/SKILL.md'), 'RUNTIME');
  const payload = { key: w.key, activities: slots.map(({ key }) => ({ slot_key: key })) };
  const { contract, profile } = parseFoundationProfile(files.get(ref.path)?.toString('utf8'), w.runtime, { payload: bundle }, { payload });
  const declared = new Set();
  const support = skillSupport(files, agent.workflow_skill, declared, { document_role: 'workflow-index', version: w.version });
  const index = agent.workflow_skill.replace(/SKILL\.md$/, 'references/activity-methods.json');
  check(same(agent, { workflow_skill: agent.workflow_skill, support_files: support }) && support.includes(index), 'SUPPORT');
  const manifest = JSON.parse(files.get(index));
  const rows = w.activities.map(({ activity_ref, skill_path, skill_name, skill_version }) => ({
    activity_ref, skill_path, skill_name, skill_version,
  }));
  check(manifest.workflow_key === w.key && same(manifest.activities, rows)
    && same(manifest.verification, w.verification), 'MANIFEST');
  const methods = {};
  const steps = slots.map(({ key, source, method }, i) => {
    skillSupport(files, method.skill_path, declared, { activity_ref: method.activity_ref,
      activity_version: source.version, version: method.skill_version, method_role: 'single-activity',
      primary_execution: 'agent-v1', instruction_dependencies: 'self-contained' });
    methods[key] = { skill: method.skill_path };
    const phase = source.runtime.phase === 'finalize' ? 'finalize' : 'source';
    return { key, order: i + 1, budget: source.budget, failure: source.failure,
      runtime: { phase, protocol: 'json-stdio-v1', entry: 'host.mjs', executor_kind: 'agent', on_status: reg.on_status } };
  });
  check(same(contract, { workflow: w.key, goal: reg.goal, activities: steps })
    && same(doc.always_run ?? [], steps.at(-1).runtime.phase === 'finalize' ? [steps.at(-1).key] : [])
    && steps.slice(0, -1).every(s => s.runtime.phase !== 'finalize')
    && same(profile, { commander: { provider: 'codex', model: reg.model }, workflow_agent: agent,
      skill_source: { repository: CENTRAL_REPO, revision: bundle.revision }, skill_runtime: { activities: methods }, files: profile.files })
    && same([...declared].sort(), Object.keys(profile.files).sort()), 'PROFILE');
  const expected = [{ kind: 'code', ...ref }, ...[...declared].sort().map(path => ({
    kind: 'skill', repo: CENTRAL_REPO, revision: bundle.revision, path, digest: 'sha256:' + profile.files[path],
  }))];
  check(same(w.definition_bindings, expected), 'BINDINGS');
  return w.definition_bindings;
}

async function resolveSlots({ document: doc, workflow: w, files }, loadOwner) {
  check(Array.isArray(doc.activities) && doc.activities.length > 0 && Array.isArray(w.activities)
    && doc.activities.length === w.activities.length, 'ACTIVITIES');
  const seen = new Set(), slots = [];
  for (const [index, slot] of doc.activities.entries()) {
    const method = w.activities[index];
    let source = slot, from = w.key, order = index + 1;
    if (Object.hasOwn(slot, 'ref')) {
      check(Object.keys(slot).length === 1 && typeof slot.ref === 'string', 'REFERENCE');
      const [ownerKey, key, ...rest] = slot.ref.split('.');
      check(ownerKey !== w.key && validKey(ownerKey) && validKey(key) && !rest.length, 'REFERENCE_OWNER');
      const owner = await loadOwner(ownerKey);
      const path = owner.workflow.contract_source.path;
      check(files.get(path)?.equals(owner.files.get(path)), 'REFERENCE_SOURCE');
      const matches = owner.document.activities.filter(a => (a.key ?? a.ref?.split('.')[1]) === key);
      check(matches.length === 1 && matches[0].key === key && !Object.hasOwn(matches[0], 'ref'), 'REFERENCE_TARGET');
      source = matches[0];
      from = ownerKey;
      order = owner.document.activities.indexOf(source) + 1;
      check(same(owner.workflow.activities[order - 1], method)
        && owner.workflow.definition_bindings.some(b => b.kind === 'skill' && b.path === method.skill_path), 'REFERENCE_TARGET');
    }
    check(source.order === order && validKey(source.key) && nonempty(source.name)
      && source.implementation_bindings === undefined && source.execution?.primary_kind === 'agent'
      && source.runtime?.entry === 'host.mjs' && source.runtime.protocol === 'json-stdio-v1'
      && source.runtime.executor_kind === 'agent', 'ACTIVITY');
    const { key } = source;
    check(!seen.has(key) && method.activity_ref === (slot.ref ?? `${w.key}.${key}`)
      && method.activity_version === source.version && nonempty(method.skill_name)
      && method.skill_path?.endsWith('/' + method.skill_name + '/SKILL.md')
      && Array.isArray(source.steps) && source.steps.length > 0
      && source.steps.every(s => same(s.implementation, { status: 'implemented', ref: method.skill_path })), 'METHOD');
    seen.add(key);
    slots.push({ key, source, method, from, ref: slot.ref ?? null });
  }
  return slots;
}

async function prepareOwner(row, { loadOwner, definitions, shared, options }) {
  const pkg = await loadOwner(row.key), { document, workflow } = pkg;
  const slots = await resolveSlots(pkg, loadOwner);
  const hosts = verifyProfile(pkg, slots);
  const privateHostSlot = slots.find(s => !s.ref && !shared.has(s.method.activity_ref));
  check(privateHostSlot, 'PRIVATE_HOST');
  const activities = [];
  for (const slot of slots) {
    if (slot.ref) {
      activities.push({ ref: slot.ref });
      if (definitions.has(slot.ref)) continue;
    }
    const { method, source } = slot;
    const skill = hosts.find(b => b.path === method.skill_path);
    const declared = [{ ...skill, name: method.skill_name, version: method.skill_version }];
    if (slot === privateHostSlot) declared.push(...hosts.map(b => ({ ...b, purpose: 'foundation_host' })));
    const activity = { ...source, implementation_bindings: declared };
    const bindings = await validateImplementationBindings(activity, async b => {
      check(declared.includes(b), 'EXTRA_BINDING');
      const { content, resolved_source } = await readCentralBinding(b, options);
      if (resolved_source) b.resolved_source = resolved_source;
      return content;
    });
    if (slot === privateHostSlot) {
      const index = bindings.find(b => b.path === workflow.workflow_skill.path);
      check(index?.name === workflow.workflow_skill.name && index.version === workflow.version, 'WORKFLOW_SKILL');
    }
    if (!slot.ref) activities.push(activity);
    const resolved = { ...activity, from: slot.from };
    definitions.set(method.activity_ref, { activity: resolved, bindings, sha256: stepSha256(resolved) });
  }
  return { ...document, source_repo: CENTRAL_REPO, runtime: workflow.runtime, activities };
}

export async function loadCentralPlans(registrations, revision, options = {}) {
  check(typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision), 'REVISION');
  for (const row of registrations) validateRegistration(row);
  check(['key', 'id'].every(field => new Set(registrations.map(w => w[field])).size === registrations.length), 'DUPLICATE');
  const active = registrations.filter(w => w.status !== 'retired');
  if (!active.length) return [];
  const registered = new Map(registrations.map(row => [row.key, row]));
  const owners = new Map(), definitions = new Map(), plans = [];
  async function loadOwner(key) {
    if (owners.has(key)) return owners.get(key);
    const row = registered.get(key);
    check(row, 'REFERENCE_OWNER');
    const pkg = await readCentralWorkflow(row.key, revision, options);
    const { document: doc, workflow: w } = pkg;
    check(w.contract_source.path === row.source_path && w.contract_source.repo === row.source_repo
      && w.contract_source.revision === revision && doc.version === 1
      && doc.workflow === row.source_workflow && doc.capability === row.capability_code
      && doc.commander_skill === undefined && doc.input_schema === undefined
      && (doc.capability_id === undefined || doc.capability_id === row.capability_id), 'OWNER');
    owners.set(row.key, pkg);
    return pkg;
  }
  const shared = await centralReferencedActivities(revision, options);
  for (const workflow of active) {
    const contract = await prepareOwner(workflow, { loadOwner, definitions, shared, options });
    plans.push({ workflow, contract });
  }
  return plans.map(({ workflow, contract }) => ({
    workflow, contract, activities: contract.activities.map((slot, i) => ({
      ...definitions.get(slot.ref ?? `${workflow.key}.${slot.key}`), source_ref: slot.ref ?? null, sequence_no: i + 1,
    })),
  }));
}
