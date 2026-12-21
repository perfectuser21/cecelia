import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { pathOwnedCapabilities } from '../../../packages/brain/src/map/path-ownership.js';

test('开发闭环只精确认领 playground 的依赖锁文件', () => {
  const manifest = new URL('../../../packages/brain/config/map-manifests/cecelia.v1.json', import.meta.url);
  const { capabilities } = JSON.parse(readFileSync(manifest, 'utf8'));
  const nodes = capabilities.map(attributes => ({ attributes }));
  const owners = path => pathOwnedCapabilities(path, nodes).map(node => node.attributes.key);
  const file = 'playground/package-lock.json';
  assert.deepEqual(owners(file), ['F1']);
  assert.ok(capabilities.find(node => node.key === 'F1').exact_paths.includes(file));
  for (const path of [file + '.bak', file + '/child', 'playground/package.json', 'playground/server.js', 'playground/tests/package-lock.json']) {
    assert.equal(owners(path).includes('F1'), false, path);
  }
});
