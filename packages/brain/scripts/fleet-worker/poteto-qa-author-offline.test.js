import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('在无测试框架的 Node 子进程中核对多判据重写、拒绝、签名和线程隔离',()=>{
  const result=spawnSync(process.execPath,['--no-global-search-paths','--input-type=commonjs'],{
    cwd:fileURLToPath(new URL('../../../../',import.meta.url)),
    input:fs.readFileSync(new URL('./qa-author-offline.fixture.cjs',import.meta.url)),
    encoding:'utf8',env:{},timeout:10000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status,result.stderr).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual([
    '合格首稿','缺项后全量重写','无效断言后全量重写','连续缺项',
    '分项补全','分项末项缺证','分项判据错位','分项复核拒绝','分项复核复用线程','连续无效',
    '重写后复核拒绝','重写沿用初稿线程','复核沿用重写线程',
  ]);
},12000);
