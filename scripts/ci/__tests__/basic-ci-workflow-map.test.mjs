import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { pathOwnedCapabilities } from '../../../packages/brain/src/map/path-ownership.js';

test('开发闭环只认领 主线 CI 的指定工作流路径', () => {
  const manifest = new URL('../../../packages/brain/config/map-manifests/cecelia.v1.json', import.meta.url);
  const { capabilities } = JSON.parse(readFileSync(manifest, 'utf8'));
  const nodes = capabilities.map(attributes => ({ attributes }));
  const owners = path => pathOwnedCapabilities(path, nodes).map(node => node.attributes.key);
  const config = '.github/workflows/ci.yml';
  assert.deepEqual(owners(config), ['F1']);
  assert.ok(capabilities.find(node => node.key === 'F1').exact_paths.includes(config));
  for (const path of [config + '.bak', config + '/child', '.github/dependabot.yaml', '.github/workflows/other.yml']) {
    assert.equal(owners(path).includes('F1'), false, path);
  }
});
