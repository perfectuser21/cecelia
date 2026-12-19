import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { required, readOptions, stage } from '../../tests/regression/foundation-native-skills/stage.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function verifyActivator(program, pin) {
  const stat = fs.lstatSync(program);
  if (!path.isAbsolute(program) || !stat.isFile() || (stat.mode & 0o022) ||
      ![0, process.getuid()].includes(stat.uid) || hash(fs.readFileSync(program)) !== pin) {
    throw Error('activator_invalid');
  }
  fs.accessSync(program, fs.constants.X_OK);
}

function release() {
  const names = [...required, 'activator', 'activator-sha256'];
  const options = Object.fromEntries(names.map(name => [name, { type: 'string' }]));
  const { values } = parseArgs({ options: { ...options, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('用法：node scripts/ops/release-native-worker.mjs ' +
      names.map(name => '--' + name + ' <值>').join(' '));
    console.log('仅传入发行方核准的本机激活器绝对路径和摘要。回归通过后传递输出目录和 Worker SHA。' +
      '激活器负责原有版本授权、空闲检查、launchd 切换、健康检查和异常回退。');
    return;
  }
  if (names.some(name => !values[name])) throw Error('options_missing');
  const program = values.activator;
  const pin = values['activator-sha256'];
  verifyActivator(program, pin);
  const inputs = readOptions(required.map(name => '--' + name + '=' + values[name]));
  const { output } = stage(inputs);
  const receipt = JSON.parse(fs.readFileSync(path.join(output, 'ready.json')));
  const report = path.join(output, 'regression/report.json');
  if (receipt.schema !== 'foundation-native-worker-staging/v1' || receipt.status !== 'ready' ||
      receipt.phase !== 'pre_activation' || receipt.activation_performed !== false ||
      receipt.worker_sha !== inputs['worker-sha'] || receipt.skills_sha !== inputs['skills-sha'] ||
      receipt.candidate !== path.join(output, 'candidate') || receipt.report !== report ||
      receipt.report_sha256 !== hash(fs.readFileSync(report))) throw Error('receipt_invalid');

  verifyActivator(program, pin);
  const result = spawnSync(program, [output, receipt.worker_sha], { stdio: 'inherit', shell: false });
  if (result.status !== 0) throw Error('activation_failed');
}

try {
  release();
} catch (error) {
  const reason = /^[a-z]+(?:_[a-z]+)+$/.test(error.message) ? error.message : 'release_input_error';
  console.error('原生 Worker 发布失败（' + reason + '）。暂存日志见输出目录 stage.log 和 failed.json。');
  process.exitCode = 1;
}
