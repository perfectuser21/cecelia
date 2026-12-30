#!/usr/bin/env bash
# 从仓库根目录只读核对 Brain 版本。版本是否递增由 check-brain-version-bump.sh 验证。
exec node --input-type=module <<'NODE'
import { readFileSync } from 'node:fs';

const source = 'packages/brain/package.json';
const lock = 'packages/brain/package-lock.json';
const errors = [];

function read(file, parse = JSON.parse) {
  try {
    return parse(readFileSync(file, 'utf8'));
  } catch (error) {
    errors.push(file + (error instanceof SyntaxError ? ' JSON 格式无效' : ' 缺失或无法读取'));
  }
}

const version = read(source)?.version;
if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  console.error('Brain 版本同步失败，' + source + ' 缺失、无法读取或 version 不是有效的三段版本号');
  process.exit(1);
}

function check(field, actual) {
  if (actual !== version) errors.push(field + ': ' + (actual ?? '缺失') + '，应为 ' + version);
}

const brainLock = read(lock);
check(lock + ' version', brainLock?.version);
check(lock + ' packages[""].version', brainLock?.packages?.['']?.version);
check('package-lock.json packages["packages/brain"].version', read('package-lock.json')?.packages?.['packages/brain']?.version);
check('.brain-versions', read('.brain-versions', text => text.replace(/\r?\n$/, '').split(/\r?\n/).at(-1)));
check('DEFINITION.md', read('DEFINITION.md', text =>
  text.match(/^[ \t]*(?:\*\*)?Brain[ \t]+版本(?:\*\*)?[ \t]*:[ \t]*(\S+)/m)?.[1]));

if (errors.length) {
  console.log('Brain 版本不一致');
  console.log(errors.join('\n'));
  console.log('从仓库根目录同步上述字段。保留 .brain-versions 历史，核对末行后重新运行 bash scripts/check-version-sync.sh。');
  process.exitCode = 1;
} else {
  console.log('Brain 版本一致 ' + version);
}
NODE
