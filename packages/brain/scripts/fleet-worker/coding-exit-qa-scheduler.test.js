import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

describe('隔离调度器入口', () => {
  it('拒绝宿主机和错误数据库配置，不读取业务状态', () => {
    const script = fileURLToPath(new URL('./coding-exit-qa-scheduler.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script], {
      cwd: '/tmp', encoding: 'utf8', timeout: 5000,
      env: { PATH: '/usr/bin:/bin', DB_HOST: '/tmp', DB_NAME: 'cecelia_scratch', DB_USER: 'cecelia_qa' },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('coding_exit_qa_boundary_invalid');
    expect(result.stdout).not.toContain('PASS');
  });
});
