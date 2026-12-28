import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('../../../packages/brain/config/map-manifests/cecelia.v1.json', import.meta.url), 'utf8');
const manifest = JSON.parse(source);

function runAdapter(t, input) {
  const cwd = mkdtempSync(join(tmpdir(), 'cecelia-manifest-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ['map/product-map-adapter.mjs', 'lib/brain-auth-headers.cjs']) {
    mkdirSync(join(cwd, file.split('/')[0]));
    copyFileSync(new URL('../../' + file, import.meta.url), join(cwd, file));
  }
  writeFileSync(join(cwd, 'cecelia.v1.json'), input);
  const output = join(cwd, 'output.json');
  const result = spawnSync(process.execPath, [
    'map/product-map-adapter.mjs', '--input', 'cecelia.v1.json', '--scope', 'cecelia',
    '--decision-id', manifest.source_decision_id, '--output', output,
  ], { cwd, env: { HOME: cwd }, encoding: 'utf8' });
  return { ...result, output };
}

test('无第三方依赖时，清单 CLI 完整保留 Cecelia JSON 的所有字段', t => {
  const { status, stderr, output } = runAdapter(t, source);
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), manifest);
});

test('损坏的 JSON 不回退到 YAML 解析，也不写出清单', t => {
  const { status, stderr, output } = runAdapter(t, source.trimEnd().slice(0, -1) + ',}');
  assert.equal(status, 1);
  assert.match(stderr, /JSON 解析失败/);
  assert.equal(existsSync(output), false);
});
