import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const bridge = require('../../scripts/codex-bridge/codex-bridge.cjs');

describe('Codex Bridge legacy /run 执行合同', () => {
  it('真实进程适配器可供隔离验收复用，不引入另一套执行器', () => {
    expect(typeof bridge.executeCodex).toBe('function');
  });
  it('prompt 模式始终使用本机配置的 repo workspace，并允许跨设备映射 canonical repo', () => {
    expect(typeof bridge.resolveLegacyWorkDir).toBe('function');
    expect(bridge.resolveLegacyWorkDir({
      baseRepo: 'perfectuser21/cecelia',
      workDir: null,
      defaultWorkDir: '/machine-local/repos/cecelia',
    })).toBe('/machine-local/repos/cecelia');
  });

  it('legacy Codex 参数显式允许受控的非 git 启动目录，避免 trusted directory 秒挂', () => {
    expect(typeof bridge.buildCodexExecArgs).toBe('function');
    expect(bridge.buildCodexExecArgs('test prompt', 'read-only')).toContain('--skip-git-repo-check');
  });

  it('编码端点在申请账号前拒绝缺少、矛盾或不可用于状态文件的分支', async () => {
    const server = bridge.createBridgeServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/run`;
    try {
      for (const [branch, header] of [
        [undefined, undefined],
        ['cp-current', 'cp-other'],
        ['cp-../../outside', undefined],
      ]) {
        const headers = {'content-type':'application/json', ...(header ? {'x-branch': header} : {})};
        const response = await fetch(url, {
          method: 'POST', headers,
          body: JSON.stringify({ task_id: '22222222-2222-4222-8222-222222222222', task_type: 'codex_dev',
            prompt: '固定分支', base_repo: 'not-allowlisted-fixture', branch }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ ok: false, error: 'coding_branch_invalid' });
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  it('编码端点采用 Brain 请求正文的分支，同时兼容合法的旧请求头', () => {
    expect(bridge.resolveCodingBranch('cp-original', undefined)).toBe('cp-original');
    expect(bridge.resolveCodingBranch(undefined, 'cp-original')).toBe('cp-original');
  });

  it('callback 必须回传原 attempt 的 run_id', () => {
    expect(typeof bridge.buildCallbackPayload).toBe('function');
    const payload = bridge.buildCallbackPayload({
      taskId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      checkpointId: null,
      status: 'failed',
      output: 'boom',
      durationMs: 100,
    });
    expect(payload.run_id).toBe('22222222-2222-4222-8222-222222222222');
    expect(payload.executor).toBe('codex-bridge');
  });
});
