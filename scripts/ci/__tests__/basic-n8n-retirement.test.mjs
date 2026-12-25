import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../packages/workflows/', import.meta.url));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const retired = /cecelia-start|cecelia-callback|trigger-cecelia|trigger-claude|devgate|zenithjoy-engine|cecelia-run|claude -p|:9876\/execute/i;

test('可导入的 n8n 节点不再启动旧编程流程', () => {
  const dir = join(root, 'n8n');
  const files = readdirSync(dir, { recursive: true })
    .filter(path => path.endsWith('.json') && !path.startsWith('archive/'));
  assert.deepEqual(files.filter(path => retired.test(JSON.stringify(read(join(dir, path))))), []);
});

test('注册表移除旧编程流程并按实际记录统计', () => {
  const { workflows, metrics } = read(join(root, 'workflow-registry.json'));
  const active = workflows.filter(w => w.status === 'active');
  assert.deepEqual(workflows.filter(w => /cecelia-launcher|callback-handler|devgate/i.test(w.id)), []);
  assert.equal(metrics.total_workflows, workflows.length);
  assert.equal(metrics.active_workflows, active.length);
  assert.equal(metrics.departments_active, new Set(active.map(w => w.department)).size);
});

test('内容发布准备节点兼容旧平台数组、单平台和错误输入', () => {
  const flow = read(join(root, 'n8n/workflows/media/flow-内容发布.json'));
  const prepare = new Function('$input', flow.nodes.find(n => n.name === '准备').parameters.jsCode);
  const run = body => prepare({ first: () => ({ json: { body } }) })[0].json;
  assert.equal(run({ targetPlatforms: ['douyin', 'kuaishou'] }).platform, 'douyin');
  assert.equal(run({ platform: 'xiaohongshu', contentType: 'video' }).contentType, 'video');
  assert.equal(run({ platform: 'unknown' }).errorCode, 400);
});

test('备份导出仅保留媒体和运维流程，不回流编程流程', t => {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'n8n/workflows');
  for (const folder of ['media', 'tools', 'cecelia']) mkdirSync(join(output, folder), { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  const script = join(dir, 'scripts/export-from-n8n.sh');
  copyFileSync(join(root, 'scripts/export-from-n8n.sh'), script);
  execFileSync('python3', ['-c', `
import sqlite3
db = sqlite3.connect('database.sqlite')
db.executescript("""
CREATE TABLE folder(id, name);
INSERT INTO folder VALUES (1,'Cecelia'),(2,'自媒体'),(3,'基础工具');
CREATE TABLE workflow_entity(parentFolderId,name,nodes,connections,settings,staticData,active);
INSERT INTO workflow_entity VALUES
(1,'[Flow] Cecelia 任务启动器','[]',NULL,NULL,NULL,1),
(2,'[Flow] 内容发布','[]',NULL,NULL,NULL,1),
(3,'[Unit] Workflow变更同步','[{"parameters":{"command":"claude -p test"}}]',NULL,NULL,NULL,1),
(3,'[Unit] 健康检查','[]',NULL,NULL,NULL,1);
""")
`], { cwd: dir });
  writeFileSync(join(dir, 'docker'), `#!/bin/bash
sed 's|/data/database.sqlite|database.sqlite|g; s|/output/|n8n/workflows/|g' | python3 -
`, { mode: 0o755 });
  execFileSync('bash', [script], { cwd: dir, env: { PATH: dir + ':' + process.env.PATH } });
  const names = readdirSync(output, { recursive: true }).filter(f => f.endsWith('.json'))
    .map(f => read(join(output, f)).name);
  assert.deepEqual(names.sort(), ['[Flow] 内容发布', '[Unit] 健康检查']);
});
