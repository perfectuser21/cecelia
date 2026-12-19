import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('登记服务的固定发行、原生 Node、密钥分权、恢复及回退', () => {
  const script = fileURLToPath(new URL('./test-poteto-qa-registrar-install.py', import.meta.url));
  const result = spawnSync('python3', ['-I', script], { encoding:'utf8', env:{...process.env, TEST_NODE:process.execPath} });
  expect(result.status, result.stderr).toBe(0);
});
