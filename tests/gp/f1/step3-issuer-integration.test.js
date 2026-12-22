import { beforeAll, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 与断网快照使用同一个 Node 进程入口。每个进程独立的环境和回环 HTTP 不影响测试宿主。
const image=process.env.POTETO_DIRECT_TEST_IMAGE;
let run;
beforeAll(() => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  run = spawnSync(process.execPath, ['tests/gp/f1/step3-issuer-snapshot.cjs'], {
    cwd: root, env: { LANG: 'C.UTF-8', ...(image && { POTETO_DIRECT_TEST_IMAGE: image, HOME: process.env.HOME }) },
    encoding: 'utf8', timeout: image ? 120000 : 15000,
  });
}, image ? 125000 : 20000);

it.each(['旧版','单会话','自验','漂移','失败','命令失败','原单未决','缺证','未决','旧拒绝','写入前拒绝'])('统一签发及读回 %s', mode => {
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.split('\n')).toContain('核验通过 ' + mode);
});
