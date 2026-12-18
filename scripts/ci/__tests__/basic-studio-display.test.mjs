import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MACHINES, resolveMachineId } from '../../../packages/brain/src/machine-registry.js';

const root = new URL('../../../', import.meta.url);

function checkStudio(text) {
  assert.match(text, /Mac Studio.*M5 Max/);
  assert.doesNotMatch(text, /美国\s*(?:Mac mini\s*)?M4/i);
}

test('机器注册表保留美国主机身份和西安 M4 型号', () => {
  assert.equal(resolveMachineId('mmv'), 'us-mac-m4');
  checkStudio(MACHINES.find(machine => machine.id === 'us-mac-m4').name);
  assert.equal(MACHINES.find(machine => machine.id === 'xian-mac-m4').name, '西安 Mac mini M4');
});

test('任务配置页展示新机型并保留美国和西安调度值', () => {
  const page = readFileSync(new URL('apps/dashboard/src/pages/task-type-configs/TaskTypeConfigPage.tsx', root), 'utf8');
  checkStudio(page);
  assert.match(page, /\bus:\s*/);
  assert.match(page, /\bxian:\s*['"]西安\s*M4/);
});

test('命令行帮助显示美国主机实机名称', () => {
  checkStudio(execFileSync('bash', ['scripts/codex-request.sh', '--help'], { cwd: root, encoding: 'utf8' }));
});
