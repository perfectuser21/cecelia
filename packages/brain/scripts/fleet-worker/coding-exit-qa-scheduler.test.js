import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { readSchedulerSecrets } from './coding-exit-qa-scheduler.mjs';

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
  it('只接受两个不同的临时随机密钥，不接受 owner 或 observer 密码', async () => {
    const token = 'a'.repeat(64), db_password = 'b'.repeat(64);
    const input = value => Readable.from([Buffer.from(JSON.stringify(value))]);
    expect(await readSchedulerSecrets(input({ token, db_password }))).toEqual({ token, db_password });
    for (const value of [
      { token, db_password, owner_password: 'c'.repeat(64) },
      { token, db_password, observer_password: 'd'.repeat(64) },
      { token, db_password: token },
      { token, db_password: 'short' },
      { token },
    ]) {
      await expect(readSchedulerSecrets(input(value))).rejects.toThrow('coding_exit_qa_input_invalid');
    }
  });
  it('错误中不包含传入的密码', async () => {
    const secret = 'd'.repeat(64);
    const input = Readable.from([Buffer.from(JSON.stringify({ token: secret, db_password: secret, extra: secret }))]);
    await expect(readSchedulerSecrets(input)).rejects.not.toThrow(secret);
  });
  it('拒绝重复键造成的歧义', async () => {
    const token = 'a'.repeat(64), password = 'b'.repeat(64);
    const raw = `{"token":"${token}","token":"${token}","db_password":"${password}"}`;
    await expect(readSchedulerSecrets(Readable.from([Buffer.from(raw)]))).rejects.toThrow('coding_exit_qa_input_invalid');
  });
});
