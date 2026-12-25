import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, runtime, certify, git, assertDecision } from './helpers/brain-deploy-preflight-fixture.mjs';

test('预检按真实 COPY 和 Director 依赖分别记录影响，不改变发布输出', async t => {
  const f = await fixture(t);
  await f.put('packages/brain/Dockerfile', 'FROM scratch\nCOPY scripts/brain-image-retention/ /app/\nCOPY docs/instruction-book/ /docs/\n');
  await f.put('package.json', '{}');
  await f.put('package-lock.json', '{"packages":{"packages/mcp-readonly":{}}}');
  await certify(f.root);
  const base = f.commit();
  runtime(f, base);
  for (const [path, inputs] of [
    ['scripts/brain-image-retention/archive.py', ['image', 'host']],
    ['packages/workflows/n8n/flow.json', ['workflows', 'host']],
    ['docs/instruction-book/features/a.md', ['image']],
    ['packages/brain/migrations/123_new.sql', ['database']],
    ['.skills-source.json', ['skills']],
    ['scripts/brain-build.sh', ['build', 'host']],
    ['.github/workflows/ci.yml', ['pipeline']],
    ['packages/brain/src/routes/health.js', ['runtime']],
    ['package-lock.json', ['dependencies']],
    ['.prd.md', ['document']],
    ['private-unmapped-path', ['unknown']],
    ['packages/mcp-readonly/director.js', ['director']],
  ]) {
    git(f.root, 'reset', '--hard', base);
    await f.put(path, path === 'package-lock.json' ? '{"packages":{"packages/mcp-readonly":{"version":"2"}}}' : 'private-content');
    const report = await assertDecision(f, path !== '.prd.md', f.commit());
    const shadow = report.impact_shadow;
    assert.equal(shadow.recommendation, 'full_check', path);
    for (const input of inputs) assert.ok(shadow.inputs.includes(input), path + ' ' + input);
    assert.equal(shadow.director, ['package-lock.json', 'packages/mcp-readonly/director.js'].includes(path) ? 'changed' : 'unchanged', path);
    assert.equal(shadow.revision_changed, true);
    if (path.endsWith('archive.py')) assert.equal(shadow.brain, 'rebuild');
    if (path.endsWith('flow.json')) assert.equal(shadow.brain, 'unproven');
    if (inputs.includes('host')) assert.equal(shadow.host, 'review');
    assert.doesNotMatch(JSON.stringify(shadow), /private-/);
  }
});

test('旁路缺少构建和依赖信息时，原有免发证明、强制发布和拒绝路径不变', async t => {
  const f = await fixture(t);
  await f.put('.prd.md', 'update');
  const next = f.commit();
  const report = await assertDecision(f, false, next);
  assert.equal(report.action, 'no_brain_change');
  assert.equal(report.impact_shadow.recommendation, 'full_check');
  assert.equal(report.impact_shadow.director, 'unknown');
  const forced = await f.run(next, ['--force']);
  assert.equal(forced.github, 'deploy_required=true\n');
  assert.equal(forced.report.reason, 'forced');
  const stale = await f.run(f.a);
  assert.equal(stale.report.action, 'rejected');
  assert.equal(stale.report.impact_shadow.recommendation, 'full_check');
});
