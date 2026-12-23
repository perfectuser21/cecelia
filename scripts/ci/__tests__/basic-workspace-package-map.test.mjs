import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { pathOwnedCapabilities } from '../../../packages/brain/src/map/path-ownership.js';

const manifest = new URL('../../../packages/brain/config/map-manifests/cecelia.v1.json', import.meta.url);
const { capabilities } = JSON.parse(readFileSync(manifest, 'utf8'));
const nodes = capabilities.map(attributes => ({ attributes }));
const owners = path => pathOwnedCapabilities(path, nodes).map(node => node.attributes.key);

for (const directory of ['apps/api', 'packages/mcp-readonly']) {
  const file = directory + '/package.json';
  test('开发闭环只精确认领 ' + file, () => {
    assert.deepEqual(owners(file), ['F1']);
    assert.ok(capabilities.find(node => node.key === 'F1').exact_paths.includes(file));
    for (const path of [file + '.bak', file + '/child', directory + '/package-lock.json', directory + '/src/package.json']) {
      assert.equal(owners(path).includes('F1'), false, path);
    }
  });
}

for (const file of [
  'packages/mcp-readonly/director.js',
  'packages/mcp-readonly/__tests__/director.test.js',
  'packages/mcp-readonly/__tests__/director-projects.test.js',
  'packages/mcp-readonly/__tests__/director-reads.test.js',
  'packages/mcp-readonly/src/director-management.js',
  'packages/mcp-readonly/src/director-projects.js',
  'packages/mcp-readonly/src/director-reads.js',
  'packages/mcp-readonly/src/director-writes.js',
]) {
  test('指挥舱只精确认领 ' + file, () => {
    assert.deepEqual(owners(file), ['G1']);
    assert.ok(capabilities.find(node => node.key === 'G1').exact_paths.includes(file));
    for (const path of [file + '.bak', file + '/child', file.replace('director', 'server')]) {
      assert.equal(owners(path).includes('G1'), false, path);
    }
  });
}
