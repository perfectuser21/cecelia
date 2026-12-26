import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('根锁中所有 postcss-selector-parser 实例均达到安全版本 6.1.6', () => {
  const { packages } = JSON.parse(readFileSync(new URL('../../../package-lock.json', import.meta.url), 'utf8'));
  const minimum = '6.1.6'.split('.').map(Number);
  const entries = Object.entries(packages).filter(([path]) => /(^|\/)node_modules\/postcss-selector-parser$/.test(path));
  assert.ok(entries.length, '未找到 postcss-selector-parser 锁定版本');
  for (const [path, { version }] of entries) {
    assert.match(version, /^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/, path + ' 必须使用稳定版');
    const parts = version.split('+')[0].split('.').map(Number);
    const index = parts.findIndex((value, i) => value !== minimum[i]);
    assert.ok(index === -1 || parts[index] > minimum[index], path + '@' + version + ' 低于 6.1.6');
  }
});
