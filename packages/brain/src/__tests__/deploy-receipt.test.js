import { deployFixture } from './helpers/deploy-owned-fs.js';
/**
 * deploy-receipt.test.js — 九要素 T4：deploy webhook 回执接线
 *
 * 验证 POST /api/brain/deploy 的 production / staging 两分支：
 * - 发起部署时写 pending 回执（kind=deploy, target=production|staging）
 * - 按真实结果核销 confirmed / failed
 * - 鉴权失败不写回执
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, unlinkSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { parse } from 'acorn';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { setup as settlementFixture, sha as settlementSha } from '../../../../scripts/__tests__/fixtures/deploy-settlement-process.mjs';

const { settlementMock, retentionRuntimeMock } = vi.hoisted(() => ({ settlementMock: vi.fn(), retentionRuntimeMock: vi.fn() }));
vi.mock('../../../../scripts/brain-image-retention/runtime.mjs', () => ({ createRuntime: retentionRuntimeMock }));
let capturedSpawnArgs = null;
let spawnCloseHandler = null;

const { recordActionReceipt, resolveActionReceipt, execSyncMock, execFileMock } = vi.hoisted(() => ({
  recordActionReceipt: vi.fn().mockResolvedValue('r-dep'),
  resolveActionReceipt: vi.fn().mockResolvedValue(true),
  execSyncMock: vi.fn().mockReturnValue(Buffer.from('ok')),
  execFileMock: vi.fn(),
}));
vi.mock('../receipt-collector.js', () => ({ recordActionReceipt, resolveActionReceipt }));

vi.mock('../db.js', () => ({ default: { query: vi.fn() } }));
vi.mock('../actions.js', () => ({ createTask: vi.fn(), updateTask: vi.fn() }));
vi.mock('../llm-caller.js', () => ({ callLLM: vi.fn(), callLLMStream: vi.fn() }));
vi.mock('../orchestrator-chat.js', () => ({ handleChat: vi.fn() }));
vi.mock('../tick.js', () => ({ check48hReport: vi.fn() }));
vi.mock('../task-weight.js', () => ({ getTaskWeights: vi.fn() }));
vi.mock('../task-cleanup.js', () => ({
  getCleanupStats: vi.fn(),
  runTaskCleanup: vi.fn(),
  getCleanupAuditLog: vi.fn(),
}));
vi.mock('../dispatch-stats.js', () => ({ getDispatchStats: vi.fn() }));
vi.mock('../thalamus.js', () => ({ processEvent: vi.fn(), EVENT_TYPES: {} }));
vi.mock('../decision-executor.js', () => ({ executeDecision: vi.fn() }));
vi.mock('../suggestion-triage.js', () => ({
  createSuggestion: vi.fn(),
  executeTriage: vi.fn(),
  getTopPrioritySuggestions: vi.fn(),
  updateSuggestionStatus: vi.fn(),
  cleanupExpiredSuggestions: vi.fn(),
  getTriageStats: vi.fn(),
}));

vi.mock('../pr-callback-handler.js', () => ({
  verifyWebhookSignature: vi.fn(),
  extractPrInfo: vi.fn(),
  handlePrMerged: vi.fn(),
}));
vi.mock('../routes/shared.js', () => ({
  resolveRelatedFailureMemories: vi.fn(),
  getActiveExecutionPaths: vi.fn(),
  INVENTORY_CONFIG: {},
}));
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual,
  spawn: (...args) => {
    if(args[0]==='flock'||(args[0]===process.execPath&&args[1]?.[0]?.endsWith('/process-supervisor.mjs')))return actual.spawn(...args);
    capturedSpawnArgs = args;
    return {
      unref: vi.fn(),
      on: (event, handler) => { if (event === 'close') spawnCloseHandler = handler; },
    };
  },
  execSync: execSyncMock,
  execFile: execFileMock,
};});

describe('deploy webhook 回执接线（T4）', () => {
  const ORIG_REPO_ROOT = process.env.REPO_ROOT;
  let app;
  let tmpRepoRoot;
  const settlementCleanups=[];

  beforeEach(async () => {
    vi.clearAllMocks();
    retentionRuntimeMock.mockResolvedValue({ledger:{settlement:settlementMock}});
    settlementMock.mockResolvedValue({outcome:"success",git_sha:"a".repeat(40),image_id:"sha256:"+"b".repeat(64)});
    recordActionReceipt.mockResolvedValue('r-dep');
    resolveActionReceipt.mockResolvedValue(true);
    execSyncMock.mockReturnValue(Buffer.from('ok'));
    capturedSpawnArgs = null;
    spawnCloseHandler = null;
    vi.stubEnv('DEPLOY_TOKEN', 'tok');
    // 用临时目录做 REPO_ROOT，避免 production 分支在真实仓库里落 log 文件
    tmpRepoRoot = mkdtempSync(join(tmpdir(), 'deploy-receipt-test-'));
    process.env.REPO_ROOT = tmpRepoRoot;
    mkdirSync(join(tmpRepoRoot,'scripts'));writeFileSync(join(tmpRepoRoot,'scripts/staging-deploy.sh'),'fixture');
    execFileMock.mockImplementation((_bin,_args,opts,cb)=>cb(null,`STAGING_VERIFIED sha=${'a'.repeat(40)} image=sha256:${'b'.repeat(64)} request=${opts.env.STAGING_REQUEST_ID}\n`));
    // 清掉残留状态文件，否则模块启动读到 running → 409
    try { unlinkSync(deployFixture.statusFile); } catch { /* noop */ }
    vi.resetModules();
    const { default: opsRouter } = await import('../routes/ops.js');
    app = express();
    app.use(express.json());
    // 按 server.js 的真实挂载顺序装配实际 ops router，禁止启动 server 后台循环。
    const ast = parse(readFileSync(new URL('../../server.js', import.meta.url), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
    for (const { expression } of ast.body) {
      if (expression?.callee?.object?.name !== 'app' || expression.callee.property?.name !== 'use') continue;
      const [path, handler] = expression.arguments;
      if (path?.type === 'Literal' && handler?.name === 'brainRoutes') app.use(path.value, opsRouter);
    }
  });

  it('旧 dev 请求仍先由现役 deploy 鉴权处理，不触发部署', async () => {
    const res = await request(app).post('/api/brain/deploy').send({ dev: true });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid or missing deploy token');
    expect(recordActionReceipt).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
    expect(capturedSpawnArgs).toBeNull();
    expect((await request(app).get('/api/brain/deploy/dev/status')).status).toBe(404);
  });

  afterEach(async () => {
    for(const cleanup of settlementCleanups.splice(0))await cleanup();
    delete process.env.DEPLOY_TOKEN;
    if (tmpRepoRoot) {
      try { rmSync(tmpRepoRoot, { recursive: true, force: true }); } catch { /* noop */ }
      tmpRepoRoot = null;
    }
    if (ORIG_REPO_ROOT === undefined) {
      delete process.env.REPO_ROOT;
    } else {
      process.env.REPO_ROOT = ORIG_REPO_ROOT;
    }
    try { unlinkSync(deployFixture.statusFile); } catch { /* noop */ }
  });

  it('Director 503 仅返回可信阶段，拒绝泄露下游异常或重试宿主', async () => {
    const sha = 'a'.repeat(40);
    vi.stubEnv('GIT_SHA', sha);
    vi.stubEnv('ENV_REGION', 'us');
    const failure = Object.assign(Error('/private/secret'), { stage: 'secret' });
    async function check(stage, target = sha) {
      const res = await request(app).post('/api/brain/deploy').set('Authorization', 'Bearer tok')
        .send({ mode: 'director', sha: target });
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'Director 发布或版本核验失败', stage });
    }
    try {
      await check('identity', 'b'.repeat(40));
      retentionRuntimeMock.mockRejectedValueOnce(failure);
      await check('runtime');
      settlementMock.mockRejectedValueOnce(failure);
      await check('settlement');
      execFileMock.mockImplementationOnce((_bin, _args, _opts, cb) => cb(failure));
      await check('host');
      expect(execFileMock).toHaveBeenCalledTimes(1);
      execFileMock.mockImplementationOnce((_bin, _args, _opts, cb) => cb(null, { stdout: 'b'.repeat(40) }));
      await check('version');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('idle只在实际结算证明存在时明确幂等成功',async()=>{
    const res=await request(app).get('/api/brain/deploy/status');
    expect(res.body.settled).toBe(true);expect(res.body.settlement.outcome).toBe('success');
    expect(settlementMock).toHaveBeenCalled();
  });
  it('长时只读期间新发布进入running，旧settlement不得随响应放行',async()=>{
    const {deployState}=await import('../routes/ops.js');
    settlementMock.mockImplementation(async()=>{deployState.status='running';return {outcome:'success'};});
    const res=await request(app).get('/api/brain/deploy/status');
    expect(res.body.status).toBe('running');expect(res.body.settled).toBe(false);
  });
  it('真实HTTP状态查询用累计预算终止Docker读取并返回unsettled，恢复后可证明结算',async()=>{
    const fixture=await settlementFixture({after:fn=>settlementCleanups.push(fn)},{settlementTimeoutMs:650});
    retentionRuntimeMock.mockResolvedValue({ledger:fixture.ledger});
    const oldSha=process.env.GIT_SHA;process.env.GIT_SHA=settlementSha;
    try{
      fixture.state.delay=180;await fixture.save();
      const started=Date.now(),res=await request(app).get('/api/brain/deploy/status');
      expect(res.status).toBe(200);expect(res.body.settled).toBe(false);expect(res.body.settlement).toBeNull();
      expect(Date.now()-started).toBeLessThan(1800);
      await fixture.store.withLock(lease=>lease.assertHeld());
      fixture.state.delay=0;await fixture.save();
      const recovered=await request(app).get('/api/brain/deploy/status');
      expect(recovered.body.settled).toBe(true);expect(recovered.body.settlement.git_sha).toBe(settlementSha);
      expect(settlementMock).not.toHaveBeenCalled();
    }finally{if(oldSha===undefined)delete process.env.GIT_SHA;else process.env.GIT_SHA=oldSha;}
  });
  it('真实HTTP连接断开取消真实悬挂Docker后代并释放锁',async()=>{
    const fixture=await settlementFixture({after:fn=>settlementCleanups.push(fn)});
    retentionRuntimeMock.mockResolvedValue({ledger:fixture.ledger});
    fixture.state.mode='hang';await fixture.save();
    const oldSha=process.env.GIT_SHA;process.env.GIT_SHA=settlementSha;
    try{
      const pending=request(app).get('/api/brain/deploy/status'),finished=pending.then(()=>{},()=>{});
      const pidPath=join(fixture.root,'descendant.pid');
      for(let i=0;i<100&&!existsSync(pidPath);i++)await new Promise(r=>setTimeout(r,20));
      expect(existsSync(pidPath)).toBe(true);pending.abort();await finished;
      let unlocked=false;
      for(let i=0;i<100&&!unlocked;i++){
        try{await fixture.store.withLock(lease=>lease.assertHeld());unlocked=true;}
        catch(error){if(error.code!=='IMAGE_RETENTION_BUSY')throw error;await new Promise(r=>setTimeout(r,20));}
      }
      expect(unlocked).toBe(true);
      const pid=Number(readFileSync(pidPath,'utf8'));
      const {execFileSync:actualExec}=await import('node:child_process');
      let state='';try{state=actualExec('ps',['-o','stat=','-p',String(pid)],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{}
      expect(state===''||state.startsWith('Z')).toBe(true);
      expect(settlementMock).not.toHaveBeenCalled();
    }finally{if(oldSha===undefined)delete process.env.GIT_SHA;else process.env.GIT_SHA=oldSha;}
  });
  it.each(['running','rolling_back','failed','rollback_failed'])('状态%s不能被历史ledger覆盖',async status=>{
    const {deployState}=await import('../routes/ops.js');deployState.status=status;
    const res=await request(app).get('/api/brain/deploy/status');
    expect(res.body.status).toBe(status);expect(res.body.settled).toBe(false);expect(settlementMock).not.toHaveBeenCalled();
  });
  it.each(['IMAGE_RETENTION_BUSY','DOCKER_TIMEOUT'])('只读结算%s保持unsettled',async code=>{
    settlementMock.mockRejectedValue(Object.assign(Error(code),{code}));
    const res=await request(app).get('/api/brain/deploy/status');
    expect(res.status).toBe(200);expect(res.body.settled).toBe(false);expect(res.body.settlement).toBeNull();
  });

  it.each([42, {path:'a'}, ['ok',null], ['line\nbreak'], ['x'.repeat(1025)], Array(2001).fill('a')])('invalid changed_paths rejects before spawn %#',async changed_paths=>{
    const res=await request(app).post('/api/brain/deploy').set('Authorization','Bearer tok').send({changed_paths});
    expect(res.status).toBe(400);expect(capturedSpawnArgs).toBeNull();expect(recordActionReceipt).not.toHaveBeenCalled();
  });

  it('production binds the requested SHA to a fixed executable and literal argv',async()=>{
    const sha='a'.repeat(40),changed_paths=['packages/brain/src/$(touch SHOULD_NOT_EXIST).js'];
    const res=await request(app).post('/api/brain/deploy').set('Authorization','Bearer tok').send({sha,changed_paths});
    expect(res.status).toBe(202);await new Promise(r=>setTimeout(r,30));
    expect(capturedSpawnArgs[0]).toBe('bash');
    expect(capturedSpawnArgs[1]).toEqual([join(tmpRepoRoot,'scripts/deploy-local.sh'),`--changed=${changed_paths[0]}`,'main']);
    expect(capturedSpawnArgs[2].shell).not.toBe(true);
    expect(capturedSpawnArgs[2].env.EXPECTED_SHA).toBe(sha);
  });

  it('旧PM2回退鉴权后明确退役，不改源码、不安装依赖、不伪报成功',async()=>{
    expect((await request(app).post('/api/brain/deploy/rollback').send({stable_sha:'a'.repeat(40)})).status).toBe(401);
    const res=await request(app).post('/api/brain/deploy/rollback').set('Authorization','Bearer tok').send({stable_sha:'a'.repeat(40)});
    expect(res.status).toBe(410);expect(res.body.error).toBe('pm2_rollback_retired');
    expect(execSyncMock).not.toHaveBeenCalled();expect(execFileMock).not.toHaveBeenCalled();
    expect(capturedSpawnArgs).toBeNull();expect(recordActionReceipt).not.toHaveBeenCalled();
  });

  it('deployment mutation route bounds request rate before side effects',async()=>{
    for(let i=0;i<30;i++)expect((await request(app).post('/api/brain/deploy').send({})).status).toBe(401);
    const limited=await request(app).post('/api/brain/deploy').send({});
    expect(limited.status).toBe(429);expect(capturedSpawnArgs).toBeNull();expect(recordActionReceipt).not.toHaveBeenCalled();
  });

  it('production deploy → 写 pending(kind=deploy/target=production)，close(0) 核销 confirmed', async () => {
    const res = await request(app)
      .post('/api/brain/deploy')
      .set('Authorization', 'Bearer tok')
      .send({ changed_paths: ['packages/brain/src/x.js'] });
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(recordActionReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'deploy', target: 'production' })
    );
    expect(spawnCloseHandler).toBeTypeOf('function');
    spawnCloseHandler(0, null);
    await new Promise((r) => setTimeout(r, 20));
    expect(resolveActionReceipt).toHaveBeenCalledWith(
      'r-dep', 'confirmed', expect.objectContaining({ exit_code: 0 })
    );
  });

  it('production deploy close(1) → 核销 failed', async () => {
    await request(app).post('/api/brain/deploy').set('Authorization', 'Bearer tok').send({});
    await new Promise((r) => setTimeout(r, 50));
    expect(spawnCloseHandler).toBeTypeOf('function');
    spawnCloseHandler(1, null);
    await new Promise((r) => setTimeout(r, 20));
    expect(resolveActionReceipt).toHaveBeenCalledWith(
      'r-dep', 'failed', expect.objectContaining({ exit_code: 1 })
    );
  });

  it('鉴权失败 → 不写回执', async () => {
    const res = await request(app)
      .post('/api/brain/deploy')
      .set('Authorization', 'Bearer wrong')
      .send({});
    expect(res.status).toBe(401);
    await new Promise((r) => setTimeout(r, 20));
    expect(recordActionReceipt).not.toHaveBeenCalled();
  });

  it('staging 冷构建与隔离恢复允许90分钟执行但保持有限超时', async () => {
    await request(app).post('/api/brain/deploy').set('Authorization', 'Bearer tok')
      .send({ staging: true, sha: 'a'.repeat(40) });
    expect(execFileMock).toHaveBeenCalled();
    expect(execFileMock.mock.calls[0][2].timeout).toBe(90 * 60 * 1000);
  });

  it('staging deploy 成功 → record(deploy/staging) + confirmed', async () => {
    await request(app)
      .post('/api/brain/deploy')
      .set('Authorization', 'Bearer tok')
      .send({ mode: 'staging' });
    await new Promise((r) => setTimeout(r, 50));
    expect(recordActionReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'deploy', target: 'staging' })
    );
    expect(resolveActionReceipt).toHaveBeenCalledWith('r-dep', 'confirmed', expect.anything());
  });

  it('staging execFile 回调错误 → 核销 failed（含 error）', async () => {
    execFileMock.mockImplementation((_bin,_args,_opts,cb)=>cb(new Error('boom')));
    await request(app)
      .post('/api/brain/deploy')
      .set('Authorization', 'Bearer tok')
      .send({ mode: 'staging' });
    await new Promise((r) => setTimeout(r, 50));
    expect(recordActionReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'deploy', target: 'staging' })
    );
    expect(resolveActionReceipt).toHaveBeenCalledWith(
      'r-dep', 'failed', expect.objectContaining({ error: 'boom' })
    );
  });

  it('staging 输出 STAGING_SKIP_REASON=no_docker → failed 且保留错误回执', async () => {
    execFileMock.mockImplementation((_bin,_args,_opts,cb)=>cb(null,'STAGING_SKIP_REASON=no_docker\n'));
    await request(app)
      .post('/api/brain/deploy')
      .set('Authorization', 'Bearer tok')
      .send({ mode: 'staging' });
    await new Promise((r) => setTimeout(r, 50));
    expect(resolveActionReceipt).toHaveBeenCalledWith(
      'r-dep', 'failed', expect.objectContaining({ error: expect.stringContaining('未完成候选验证') })
    );
  });
});
