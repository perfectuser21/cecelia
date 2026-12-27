import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { pathOwnedCapabilities } from '../../../packages/brain/src/map/path-ownership.js';

const manifestUrl = new URL('../../../packages/brain/config/map-manifests/cecelia.v1.json', import.meta.url);
const { capabilities } = JSON.parse(readFileSync(manifestUrl, 'utf8'));
const nodes = capabilities.map(attributes => ({ attributes }));
const f1 = capabilities.find(capability => capability.key === 'F1');
const owners = path => pathOwnedCapabilities(path, nodes).map(node => node.attributes.key);

test('F1 的前缀和精确路径验收清单逐文件具有唯一归属', () => {
  for (const prefix of f1.path_prefixes) {
    const path = `${prefix}ownership-probe`;
    assert.deepEqual(owners(path), ['F1'], path);
  }
  for (const path of f1.exact_paths) assert.deepEqual(owners(path), ['F1'], path);
});

test('更具体的非 F1 前缀优先于 F1 的宽泛前缀', () => {
  const cases = [
    ['scripts/deploy/ownership-probe', 'F2'],
    ['scripts/health/ownership-probe', 'F3'],
    ['packages/brain/src/self-healing/ownership-probe', 'F4'],
    ['packages/brain/src/map/ownership-probe', 'MJ5'],
    ['scripts/map/ownership-probe', 'MJ5'],
    ['scripts/scan/ownership-probe', 'MJ5'],
  ];
  for (const [path, owner] of cases) assert.deepEqual(owners(path), [owner], path);
});
