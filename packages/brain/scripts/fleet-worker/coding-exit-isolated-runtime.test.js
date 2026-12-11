import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm, readdir, realpath, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { buildCodingExitPlan, cleanupOwnedContainer, cleanupOwnedVolume, snapshotTrustedBundle, validateCodingExitRequest, verifyContainerIsolation, verifyPinnedBrainImage, verifyMigrationEquivalence, migrationImageForSide, runCodingExitIsolated, readGitMigrationEquivalence } from './coding-exit-isolated-runtime.mjs';

const request = { base:'a'.repeat(40), head:'b'.repeat(40) };
const images = { baseline:'sha256:'+'1'.repeat(64), candidate:'sha256:'+'2'.repeat(64), postgres:'sha256:'+'3'.repeat(64),
  verifier:'sha256:'+'4'.repeat(64) };

describe('受控编码退出容器计划', () => {
  it('迁移集须由受信外层核验并绑定两个 revision，任何缺失或不一致都拒绝', async () => {
    const same = 'f'.repeat(64);
    const proof = {base:request.base,head:request.head,base_migrations_sha256:same,head_migrations_sha256:same};
    await expect(verifyMigrationEquivalence(request, async () => proof)).resolves.toBe(same);
    await expect(verifyMigrationEquivalence(request)).rejects.toThrow('migration_unconfirmed');
    await expect(verifyMigrationEquivalence(request, async () => ({ ...proof,head_migrations_sha256:'0'.repeat(64) }))).rejects.toThrow('migration_unconfirmed');
    await expect(verifyMigrationEquivalence(request, async () => ({ ...proof,head:'c'.repeat(40) }))).rejects.toThrow('migration_unconfirmed');
    await expect(verifyMigrationEquivalence(request, async () => { throw Error('failure'); })).rejects.toThrow('migration_unconfirmed');
    await expect(runCodingExitIsolated(request,{ images })).rejects.toThrow('migration_unconfirmed');
  });
  it('从真实 Git 对象逐路径比对迁移目录与迁移入口，拒绝任意一处变更', async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(),'coding-migrations-git-')));
    const git = (...args) => execFileSync('/usr/bin/git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    try {
      git('init','-q'); git('config','user.email','qa@example.invalid'); git('config','user.name','QA');
      await mkdir(join(repo,'packages/brain/migrations'),{recursive:true});
      await mkdir(join(repo,'packages/brain/src/migrations'),{recursive:true});
      const files = ['packages/brain/migrations/001.sql','packages/brain/src/migrations/legacy.sql','packages/brain/src/migrate.js'];
      for (const file of files) await writeFile(join(repo,file),'original\n');
      git('add','.');git('commit','-qm','base'); const base = git('rev-parse','HEAD');
      await writeFile(join(repo,'unrelated'),'change');git('add','.');git('commit','-qm','unrelated'); const same = git('rev-parse','HEAD');
      const verify = () => readGitMigrationEquivalence({base,head:same},{gitBinary:'/usr/bin/git',repository:repo});
      const proof = await verify(); expect(proof.base_migrations_sha256).toBe(proof.head_migrations_sha256);
      for (const file of files) {
        git('reset','--hard',base); await writeFile(join(repo,file),'different\n');git('add','.');git('commit','-qm','change');
        await expect(readGitMigrationEquivalence({base,head:git('rev-parse','HEAD')},{gitBinary:'/usr/bin/git',repository:repo})).rejects.toThrow('migration_unconfirmed');
      }
    } finally { await rm(repo,{recursive:true,force:true}); }
  });
  it('基线和候选数据库迁移均只允许固定基线镜像', () => {
    const plan = buildCodingExitPlan(request, images, '11111111-1111-4111-8111-111111111111');
    expect(migrationImageForSide(plan.baseline, images)).toBe(images.baseline);
    expect(migrationImageForSide(plan.candidate, images)).toBe(images.baseline);
    expect(migrationImageForSide(plan.candidate, images)).not.toBe(images.candidate);
  });
  it('只接受完整不同的基线和候选身份及不可变本地镜像', () => {
    expect(validateCodingExitRequest(request, images)).toBe(true);
    expect(() => validateCodingExitRequest({ ...request, head:request.base }, images)).toThrow();
    expect(() => validateCodingExitRequest({ ...request, head:'main' }, images)).toThrow();
    expect(() => validateCodingExitRequest(request, { ...images, candidate:'latest' })).toThrow();
    expect(() => validateCodingExitRequest({ ...request, passed:true }, images)).toThrow();
  });
  it('给两个版本分配独立的随机命名资源和不可共享的受保护观测面', () => {
    const run = '11111111-1111-4111-8111-111111111111';
    const plan = buildCodingExitPlan(request, images, run);
    const { baseline, candidate } = plan;
    expect(baseline.revision).toBe(request.base);
    expect(candidate.revision).toBe(request.head);
    expect(baseline.pgVolume).not.toBe(candidate.pgVolume);
    expect(baseline.controlVolume).not.toBe(candidate.controlVolume);
    expect(baseline.fleetVolume).not.toBe(candidate.fleetVolume);
    for (const side of [baseline,candidate]) {
      expect(side.runnerMounts).toContain(side.pgVolume);
      expect(side.runnerMounts).toContain(side.fleetVolume);
      expect(side.runnerMounts).not.toContain(side.controlVolume);
      expect(side.observerMounts).toContain(side.controlVolume);
      expect(side.labels['com.perfect21.qa.run']).toBe(run);
    }
  });
  it('拒绝碰撞名称与非法运行身份', () => {
    expect(() => buildCodingExitPlan(request, images, '../../shared')).toThrow();
    expect(() => buildCodingExitPlan(request, images, '')).toThrow();
  });
  it('清理前逐项核对任务标签与 Docker 不可变身份，错标签不得删除', async () => {
    const plan = buildCodingExitPlan(request, images, '11111111-1111-4111-8111-111111111111');
    const labels = plan.baseline.labels;
    const id = 'a'.repeat(64), name = plan.baseline.postgresName;
    const cmd = vi.fn(async args => {
      if (args[0] === 'inspect') return { code:0, stdout:JSON.stringify({ Id:id, Name:'/'+name,
        Config:{ Labels:labels }, State:{ Running:false } }) };
      if (args[0] === 'rm') return { code:0, stdout:id };
      throw Error('unexpected command');
    });
    await cleanupOwnedContainer(cmd, { name, id, labels });
    expect(cmd.mock.calls.some(([args]) => args[0] === 'rm' && args[1] === id)).toBe(true);
    const wrong = vi.fn(async () => ({ code:0, stdout:JSON.stringify({ Id:id, Name:'/'+name,
      Config:{ Labels:{ ...labels, 'com.perfect21.qa.run':'other' } }, State:{ Running:false } }) }));
    await expect(cleanupOwnedContainer(wrong, { name, id, labels })).rejects.toThrow();
    expect(wrong).toHaveBeenCalledTimes(1);
  });
  it('只删除拥有指定 run 标签和准确名称的临时卷', async () => {
    const plan = buildCodingExitPlan(request, images, '11111111-1111-4111-8111-111111111111');
    const name = plan.candidate.pgVolume, labels = plan.candidate.labels;
    const cmd = vi.fn(async args => args[1] === 'inspect'
      ? { code:0, stdout:JSON.stringify({ Name:name, Labels:labels }) }
      : { code:0, stdout:name });
    await cleanupOwnedVolume(cmd, { name, labels });
    expect(cmd.mock.calls.at(-1)[0]).toEqual(['volume','rm',name]);
    const wrong = vi.fn(async () => ({ code:0, stdout:JSON.stringify({ Name:name, Labels:{} }) }));
    await expect(cleanupOwnedVolume(wrong, { name, labels })).rejects.toThrow();
    expect(wrong).toHaveBeenCalledTimes(1);
  });
  it('真实镜像读取须同时符合不可变 ID 和唯一 GIT_SHA，不能是另一个版本', async () => {
    const id = images.baseline;
    const correct = vi.fn().mockResolvedValue({code:0,stdout:JSON.stringify({Id:id,Config:{Env:['GIT_SHA='+request.base],Volumes:{}}})});
    await expect(verifyPinnedBrainImage(correct,id,request.base)).resolves.toBeUndefined();
    const wrong = vi.fn().mockResolvedValue({code:0,stdout:JSON.stringify({Id:id,Config:{Env:['GIT_SHA='+request.head],Volumes:{}}})});
    await expect(verifyPinnedBrainImage(wrong,id,request.base)).rejects.toThrow();
    const duplicate = vi.fn().mockResolvedValue({code:0,stdout:JSON.stringify({Id:id,Config:{Env:['GIT_SHA='+request.base,'GIT_SHA='+request.head],Volumes:{}}})});
    await expect(verifyPinnedBrainImage(duplicate,id,request.base)).rejects.toThrow();
  });
  it('只将哈希一致的受控测试脚本复制到独立只读目录，不暴露其他文件', async () => {
    const src = await realpath(await mkdtemp(join(tmpdir(),'coding-bundle-test-')));
    const name = 'coding-exit-qa-broker.mjs', bytes = Buffer.from('export const fixture=1;');
    await writeFile(join(src,name),bytes,{mode:0o600});
    await writeFile(join(src,'unrelated-secret'),'do-not-copy',{mode:0o600});
    const digest = createHash('sha256').update(bytes).digest('hex');
    const snapshot = await snapshotTrustedBundle(src,{[name]:digest},[name]);
    try {
      expect(await readdir(snapshot.path)).toEqual([name]);
      await expect(snapshotTrustedBundle(src,{[name]:'0'.repeat(64)},[name])).rejects.toThrow();
    } finally { await snapshot.cleanup(); await rm(src,{recursive:true,force:true}); }
  });
  it('候选容器必须断网、只读、无特权并只挂预期只读卷', () => {
    const labels = { 'com.perfect21.qa.run':'11111111-1111-4111-8111-111111111111', 'com.perfect21.qa.role':'candidate' };
    const image = images.candidate, id = 'a'.repeat(64), name = 'coding-exit-qa-'+'1'.repeat(32)+'-candidate-runner';
    const mounts = [{Type:'volume',Name:'fixture-pg',Destination:'/run/qa-postgres',RW:false},
      {Type:'volume',Name:'fixture-fleet',Destination:'/run/qa-fleet',RW:false}];
    const item = {Id:id,Name:'/'+name,Image:image,Config:{Labels:labels,User:'65534:65534'},
      HostConfig:{NetworkMode:'none',ReadonlyRootfs:true,Privileged:false,CapDrop:['ALL'],CapAdd:[],
        Memory:805306368,MemorySwap:805306368,PidsLimit:128,NanoCpus:1000000000,
        SecurityOpt:['no-new-privileges'],PortBindings:{},Binds:[],PidMode:'',IpcMode:'',PublishAllPorts:false},Mounts:mounts};
    const expected = {id,name,image,labels,user:'65534:65534',mounts};
    expect(() => verifyContainerIsolation(item,expected)).not.toThrow();
    expect(() => verifyContainerIsolation({...item,HostConfig:{...item.HostConfig,NetworkMode:'host'}},expected)).toThrow();
    expect(() => verifyContainerIsolation({...item,Mounts:[...mounts,{Type:'bind',Source:'/var/run/docker.sock',Destination:'/docker',RW:true}]},expected)).toThrow();
    expect(() => verifyContainerIsolation({...item,HostConfig:{...item.HostConfig,Privileged:true}},expected)).toThrow();
  });
});
