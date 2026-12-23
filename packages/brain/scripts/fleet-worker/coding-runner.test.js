import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmodSync, mkdtempSync, rmSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createCodingRunner } = require('./coding-runner.cjs');
const request = () => ({
  machine_id:'us-mac-m4', account_id:'team1', repo:'perfectuser21/cecelia', branch:'cp-isolation-fixture',
  task_id:randomUUID(), run_id:randomUUID(), request_nonce:randomUUID(),
});

function fixture(startCode) {
  const root = mkdtempSync(join(tmpdir(), 'poteto-runner-fixture-'));
  const result = join(root, 'launched.jsonl');
  const launcher = join(root, 'fixture-launcher');
  writeFileSync(launcher, `#!${process.execPath}\n${startCode(result)}\n`, { mode: 0o500 });
  const options = { stateRoot:join(root, 'state'), launcher,
    launcherSha256:createHash('sha256').update(readFileSync(launcher)).digest('hex') };
  return { root, options, result };
}

async function waitForExit(runner, identity) {
  for (let i=0; i<100; i++) {
    const state = runner.inspect(identity);
    if (state.status === 'exited') return state;
    await delay(25);
  }
  throw Error('fixture operation did not exit');
}

describe('Mac Studio 受管编码 Launcher', () => {
  it('保存实际 QA authority pin，拒绝把同一 run 重放到另一来源版本',async()=>{
    const {root,options}=fixture(()=>`process.exit(0);`);
    try{
      const runner=createCodingRunner(options),identity={...request(),pr:41,base:'d'.repeat(40),head:'a'.repeat(40),authority_digest:'1'.repeat(64)};
      await runner.start(identity);
      const stored=JSON.parse(readFileSync(join(options.stateRoot,identity.task_id,identity.run_id,'request.json'),'utf8'));
      expect(stored.authority_digest).toBe(identity.authority_digest);
      expect(()=>runner.inspect({...identity,authority_digest:'2'.repeat(64)})).toThrow('coding_run_identity_conflict');
      await expect(runner.start({...identity,authority_digest:'2'.repeat(64)})).rejects.toMatchObject({message:'coding_run_identity_conflict'});
      expect(await waitForExit(runner,identity)).toMatchObject({status:'exited',exit_code:0});
    }finally{rmSync(root,{recursive:true,force:true});}
  });
  it('Toonflow 普通启动器继承 Worker 的 GitHub 令牌和既有环境隔离', async () => {
    const { root, options, result } = fixture(output =>
      `require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify({
        authorized: process.env.GH_TOKEN === 'synthetic-parent-fixture', unrelated: !!process.env.UNRELATED_SECRET,
      }));`);
    vi.stubEnv('GH_TOKEN', 'synthetic-parent-fixture');
    vi.stubEnv('UNRELATED_SECRET', 'non-forwarded-fixture-value');
    try {
      const identity = { ...request(), repo: 'perfectuser21/zenithjoy-toonflow', account_id: 'team6' };
      const runner = createCodingRunner(options);
      expect(await runner.start(identity)).toEqual({ status: 'accepted' });
      expect(await waitForExit(runner, identity)).toMatchObject({ status: 'exited', exit_code: 0 });
      expect(JSON.parse(readFileSync(result, 'utf8'))).toEqual({ authorized: true, unrelated: false });
      const requestFile = join(options.stateRoot, identity.task_id, identity.run_id, 'request.json');
      expect(readFileSync(requestFile, 'utf8')).not.toContain('synthetic-parent-fixture');
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('同一次请求重放及 Worker 重建均只启动一次，子进程退出结果可重新读回', async () => {
    const {root, options, result} = fixture(output => `require('node:fs').appendFileSync(${JSON.stringify(output)},process.argv[2]+'\\n');setTimeout(()=>process.exit(0),350);`);
    try {
      const identity = request();
      const first = createCodingRunner(options);
      expect(await first.start(identity)).toEqual({status:'accepted'});
      const restarted = createCodingRunner(options);
      expect(await restarted.start({...identity,request_nonce:randomUUID()})).toEqual({status:'already_accepted'});
      await expect(restarted.start({...identity,run_id:randomUUID()})).rejects.toMatchObject({message:'coding_task_already_running'});
      await expect(restarted.start({...identity,branch:'cp-other-branch'})).rejects.toMatchObject({message:'coding_run_identity_conflict'});
      expect(await waitForExit(restarted, identity)).toMatchObject({status:'exited',exit_code:0});
      expect(readFileSync(result,'utf8').trim().split('\n')).toHaveLength(1);
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  it('Workspace 只读取当前运行尚未过期的原候选请求', async () => {
    const { root, options } = fixture(() => 'setTimeout(()=>{},2000);');
    const identity = { ...request(), repo: 'perfectuser21/zenithjoy-workspace', account_id: 'team6' };
    const runner = createCodingRunner(options);
    try {
      expect(await runner.start(identity)).toEqual({ status: 'accepted' });
      for (let attempt = 0; attempt < 80 && runner.inspect(identity).status !== 'running'; attempt++) await delay(25);
      expect(runner.inspect(identity)).toMatchObject({ status: 'running' });
      const { task_id, run_id, repo } = identity;
      const candidate = { pr: 14, head: 'a'.repeat(40), base: 'b'.repeat(40) };
      const file = join(options.stateRoot, task_id, run_id, 'shipping-request.json');
      writeFileSync(file, JSON.stringify({ action: 'request_merge', task_id, run_id, repo, ...candidate }), { mode: 0o600 });
      expect(runner.inspectShipping({ ...identity, ...candidate })).toEqual({ status: 'requested' });
      const stale = new Date(Date.now() - 11 * 60_000);
      utimesSync(file, stale, stale);
      expect(() => runner.inspectShipping({ ...identity, ...candidate })).toThrow('coding_shipping_unconfirmed');
    } finally {
      await waitForExit(runner, identity);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('同一后置运行持久化合并树身份，Worker 重建不重复启动', async () => {
    const { root, options, result } = fixture(output =>
      `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'started\\n');`);
    try {
      const identity = { ...request(), repo: 'perfectuser21/zenithjoy-toonflow', phase: 'post-merge',
        base: 'a'.repeat(40), head: 'b'.repeat(40), merge_sha: 'c'.repeat(40), merge_tree: 'd'.repeat(40), pr: 121 };
      const runner = createCodingRunner(options);
      expect(await runner.start(identity)).toEqual({ status: 'accepted' });
      const restarted = createCodingRunner(options);
      await expect(restarted.start({ ...identity, merge_tree: 'e'.repeat(40) }))
        .rejects.toMatchObject({ message: 'coding_run_identity_conflict' });
      expect(await waitForExit(restarted, identity)).toMatchObject({ status: 'exited', exit_code: 0 });
      expect(await restarted.start({ ...identity, request_nonce: randomUUID() })).toEqual({ status: 'already_accepted' });
      expect(readFileSync(result, 'utf8')).toBe('started\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('Worker 重建后只在原进程组确实消失时结束遗留运行', async () => {
    const {root, options, result} = fixture(output => `require('node:fs').writeFileSync(${JSON.stringify(output)},'active');setTimeout(()=>{},5000);`);
    try {
      const identity = request();
      const first = createCodingRunner(options);
      await first.start(identity);
      const runRoot = join(options.stateRoot, identity.task_id, identity.run_id);
      const launch = JSON.parse(readFileSync(join(runRoot, 'submitted.json'), 'utf8'));
      for (let i=0;i<40;i++) {
        try { if (readFileSync(result,'utf8') === 'active') break; } catch {}
        await delay(25);
      }
      expect(readFileSync(result,'utf8')).toBe('active');
      const restarted = createCodingRunner(options);
      expect(restarted.maintenance()).toEqual({pending:1});
      process.kill(-launch.supervisor_pid, 'SIGTERM');
      expect(await waitForExit(restarted, identity)).toMatchObject({
        status:'exited', exit_code:null, error:'coding_supervisor_lost',
      });
      expect(restarted.maintenance()).toEqual({pending:0});
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  it('经受管启动器交接 GitHub 授权，保留其余环境隔离', async () => {
    const {root, options, result} = fixture(output => `require('node:fs').writeFileSync(${JSON.stringify(output)},JSON.stringify({authorized:process.env.GH_TOKEN==='fixture-github-credential',unrelated:!!process.env.UNRELATED_SECRET}));`);
    const previousToken = process.env.GH_TOKEN;
    const previousUnrelated = process.env.UNRELATED_SECRET;
    try {
      process.env.GH_TOKEN = 'fixture-github-credential';
      process.env.UNRELATED_SECRET = 'non-forwarded-fixture-value';
      const runner = createCodingRunner(options), identity = request();
      await runner.start(identity);
      expect(await waitForExit(runner,identity)).toMatchObject({status:'exited',exit_code:0});
      expect(JSON.parse(readFileSync(result,'utf8'))).toEqual({authorized:true,unrelated:false});
      const requestRecord = readFileSync(join(options.stateRoot,identity.task_id,identity.run_id,'request.json'),'utf8');
      expect(requestRecord).not.toContain('fixture-github-credential');
    } finally {
      if (previousToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = previousToken;
      if (previousUnrelated === undefined) delete process.env.UNRELATED_SECRET; else process.env.UNRELATED_SECRET = previousUnrelated;
      rmSync(root,{recursive:true,force:true});
    }
  });

  it('Launcher 摘要漂移时启动前拒绝', async () => {
    const {root, options, result} = fixture(output => `require('node:fs').writeFileSync(${JSON.stringify(output)},'unexpected');`);
    try {
      const runner = createCodingRunner(options);
      chmodSync(options.launcher, 0o700);
      writeFileSync(options.launcher, 'other bytes');
      chmodSync(options.launcher, 0o500);
      await expect(runner.start(request())).rejects.toMatchObject({message:'coding_launcher_unverified'});
      expect(() => readFileSync(result)).toThrow();
    } finally { rmSync(root,{recursive:true,force:true}); }
  });
});

it('独立 QA 重启后按原开发 run 去重，将完整 pin 原样交给 issuer', async () => {
  const {root,options,result}=fixture(output=>`require('node:fs').copyFileSync(process.argv[2],${JSON.stringify(output)})`);
  try {
    const identity={task_id:randomUUID(),run_id:randomUUID(),development_run_id:randomUUID(),request_nonce:randomUUID(),
      machine_id:'us-mac-m4',repo:'perfectuser21/zenithjoy-skills',pr:22,base:'a'.repeat(40),head:'b'.repeat(40)};
    const runner=createCodingRunner(options);
    expect(await runner.start(identity)).toEqual({status:'accepted'});
    expect(await waitForExit(runner,identity)).toMatchObject({status:'exited',exit_code:0});
    expect(JSON.parse(readFileSync(result,'utf8'))).toEqual(identity);
    const restarted=createCodingRunner(options);
    expect(await restarted.start({...identity,request_nonce:randomUUID()})).toEqual({status:'already_accepted'});
    const rotated={...identity,development_run_id:randomUUID()};
    expect(()=>restarted.inspect(rotated)).toThrow('coding_run_identity_conflict');
    await expect(restarted.start(rotated)).rejects.toThrow('coding_run_identity_conflict');
  } finally {rmSync(root,{recursive:true,force:true});}
});

it('受保护进程的独立通道保留拒绝原因，重启后仍可查', async () => {
  const {root, options} = fixture(() => `
    process.stderr.write('private output');
    require('node:fs').writeSync(3, 'verdict_rejected');
    process.exitCode = 1;
  `);
  try {
    const identity = { ...request(), development_run_id:null, criteria_sha256:'1'.repeat(64),
      pr:42, base:'a'.repeat(40), head:'b'.repeat(40) };
    const runner = createCodingRunner(options);
    await runner.start(identity);
    const state = await waitForExit(runner, identity);
    expect(state).toMatchObject({status:'exited', exit_code:1, qa_failure_reason:'verdict_rejected'});
    expect(JSON.stringify(state)).not.toContain('private output');
    expect(createCodingRunner(options).inspect(identity)).toEqual(state);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
