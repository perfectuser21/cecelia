import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../../', import.meta.url));
const builder='packages/brain/scripts/fleet-worker/build-qa-vitest-image.py';
const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();

test('四锁镜像拒绝把同一提交同时登记为基线和候选',()=>{
  const result=spawnSync('python3',[builder,revision,'sha256:'+'1'.repeat(64),revision,revision,'.'],
    {cwd:root,encoding:'utf8',env:{...process.env,DOCKER_HOST:'unix:///nonexistent/qa.sock'}});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/基线与候选不能相同/);
});
