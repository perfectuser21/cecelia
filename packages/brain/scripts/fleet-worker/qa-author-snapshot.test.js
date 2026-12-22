import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { fixture, hash, native } from './qa-authored-delivery-fixture.js';
import { authorMissingCases } from './poteto-qa-author.mjs';

const source = "const assert = require('node:assert/strict');\nassert.equal(require(process.cwd() + '/config.json').state, 'ready');\n";
function snapshot(path = 'tests/gp/state.cjs', body = source, edit = ref => ref) {
  const { pin, options, criterion, registry, keyFor } = fixture({ headed:true, noPending:true });
  const bytes = Buffer.from(body);
  const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  options.ledger.readGitHub = async url => url.includes('/contents/')
    ? { type:'file', path, sha, encoding:'base64', size:bytes.length, content:bytes.toString('base64') }
    : [{ filename:path, status:'added', sha, patch:'+新增用例' }];
  const ref = { kind:'node_behavior_ref', path, head:pin.head, source_sha256:hash(body) };
  const drafts = [], reviews = [];
  options.runJudge = async (prompt, instructions, role) => {
    const input = JSON.parse(prompt);
    (role ? reviews : drafts).push(input);
    const answer = role ? { approved:true, proposals_sha256:input.proposals_sha256 }
      : { proposals:[{ criterion, assertion:edit(ref) }] };
    return { stdin_sha256:hash(prompt), stdout:native(answer) };
  };
  return { run:()=>authorMissingCases(pin, options), drafts, reviews, ref, criterion,
    register:options.register, read:()=>readFileSync(registry.read(keyFor()).case.fixture) };
}

it('独立作者按当前候选摘要选择完整测试，复核和双版重放收到原文', async () => {
  const test = snapshot();
  await expect(test.run()).resolves.toMatchObject({status:'registered'});
  expect(test.drafts[0].snapshot_refs).toEqual([test.ref]);
  expect(test.reviews[0].proposals).toEqual([{criterion:test.criterion, assertion:{kind:'node_behavior', source}}]);
  expect(test.read()).toEqual(Buffer.from(source));
});

it.each([
  ['未知路径', ref => ({...ref,path:'tests/unknown.cjs'})],
  ['跨候选', ref => ({...ref,head:'e'.repeat(40)})],
  ['错误摘要', ref => ({...ref,source_sha256:hash('其他内容')})],
  ['混入内联源码', ref => ({...ref,source})],
  ['非测试目录', undefined, 'src/state.cjs'],
  ['非 CommonJS', undefined, 'tests/state.js'],
  ['截断源码', ref => ({...ref, source_sha256:hash('x'.repeat(49152))}), 'tests/state.cjs', 'x'.repeat(50000)],
])('拒绝%s，不复核或登记', async (_,edit,path,body) => {
  const test = snapshot(path,body,edit);
  await expect(test.run()).rejects.toMatchObject({authorExitCode:92});
  expect(test.reviews).toHaveLength(0);
  expect(test.register).not.toHaveBeenCalled();
});

it('断网快照包含八个文件时也拒绝长度仍在限额内的截断片段', () => {
  const cwd = new URL('../../../../', import.meta.url);
  const result = spawnSync(process.execPath, ['tests/gp/f1/qa-reuse-snapshot.cjs'], {
    cwd, env:{}, encoding:'utf8', timeout:10000,
  });
  expect(result.status, result.stderr).toBe(0);
}, 12000);

it.each(['引用','内联'])('无法编译的%s用例在独立复核前拒绝', async mode => {
  const body='const = ;';
  const test=snapshot('tests/bad.cjs',body,ref=>mode==='引用'?ref:{kind:'node_behavior',source:body});
  await expect(test.run()).rejects.toMatchObject({authorExitCode:92});
  expect(test.reviews).toHaveLength(0);
  expect(test.register).not.toHaveBeenCalled();
});

it('语法预检不执行候选脚本',async()=>{
  const test=snapshot('tests/never.cjs',"throw Error('only inside replay')");
  await expect(test.run()).rejects.toMatchObject({authorExitCode:90});
  expect(test.reviews).toHaveLength(1);
});
