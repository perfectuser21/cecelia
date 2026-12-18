import { execFileSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, it } from 'vitest';

it('无扩展名沙箱入口通过真实客户端验证超时取消、终态、删除和失败关闭', () => {
  const fixture = fileURLToPath(new URL('./fixture.cjs', import.meta.url));
  const root = path.resolve(path.dirname(fixture), '../../../..');
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-timeout-contract-'));
  try {
    const target = path.join(dir, 'poteto-qa-case');
    copyFileSync(fixture, target);
    const output = execFileSync(process.execPath, [target], { cwd: root, encoding: 'utf8', timeout: 5000 });
    expect(output.trim()).toBe('timeout_contract_ok');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
