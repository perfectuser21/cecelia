import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadSpec } from '../acceptance-spec.js';

function readSpec(source) {
  const folder = mkdtempSync(join(tmpdir(), 'brain-yaml-'));
  try {
    const file = join(folder, 'spec.yaml');
    writeFileSync(file, source);
    return loadSpec(file).doc;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

it('规程保留日期类型、合并键和显式覆盖，不将 on 和 yes 当布尔值', () => {
  const doc = readSpec(`version: 2026-03-17
base: &defaults
  on: yes
  enabled: true
step:
  <<: *defaults
  enabled: false
  label: "2026-03-17"
  bytes: !!binary YWJj
`);
  expect(doc.version).toStrictEqual(new Date('2026-03-17T00:00:00.000Z'));
  expect(doc.step).toStrictEqual({
    on: 'yes', enabled: false, label: '2026-03-17', bytes: new Uint8Array([97, 98, 99]),
  });
});

it('规程拒绝重复键及未登记的标签', () => {
  expect(() => readSpec('version: 1\nversion: 2')).toThrow(/duplicated mapping key/);
  expect(() => readSpec('version: !unregistered value')).toThrow(/unknown tag|unknown scalar tag/);
});

it('集合在 JSON 回执中保留成员、别名身份和特殊键，不更改对象原型', () => {
  const doc = readSpec(`members: &members !!set {a: null, b: null, __proto__: null, constructor: null}
alias: *members
empty: !!set {}
`);
  const expected = { a: null, b: null, ['__proto__']: null, constructor: null };
  expect(doc.members).toStrictEqual(expected);
  expect(doc.alias).toBe(doc.members);
  expect(Object.getPrototypeOf(doc.members)).toBe(Object.prototype);
  expect(JSON.parse(JSON.stringify(doc.members))).toStrictEqual(expected);
  expect(doc.empty).toStrictEqual({});
  expect(() => readSpec('members: !!set {a: 1}')).toThrow();
  expect(() => readSpec('members: !!set {a: null, a: null}')).toThrow();
});

it('仅将规程整数 -0 读成正零，保留浮点负零及引号内原文', () => {
  const doc = readSpec('values: [-0, !!int -0, -0.0, -00, "-0", -3]');
  expect(doc.values).toStrictEqual([0, 0, -0, -0, '-0', -3]);
});

it('带符号的二、八、十六进制整数保留旧值与零的符号', () => {
  const doc = readSpec('values: [-0x0, -0o0, -0b0, +0xA, -0o10, 0b11, 0o8, 0b2, 0xZZ]');
  expect(doc.values).toStrictEqual([-0, -0, -0, 10, -8, 3, '0o8', '0b2', '0xZZ']);
});

it('旧规程中的带符号省略整数部分小数仍是字符串', () => {
  const doc = readSpec('values: [+.0, -.5, -.5e+2, .5, -0.5, +.inf]');
  expect(doc.values).toStrictEqual(['+.0', '-.5', '-.5e+2', 0.5, -0.5, Infinity]);
  expect(() => readSpec('value: !!float -.5')).toThrow();
});
