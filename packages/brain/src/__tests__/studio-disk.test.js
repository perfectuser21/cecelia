import { studioOwners } from '../routes/studio-owners.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { seedExecutionDirectoryFixture } from './helpers/execution-directory-fixture.js';
import worker from '../../scripts/fleet-worker/fleet-worker.cjs';
import studio from '../../scripts/fleet-worker/studio-disk.cjs';
import { startFleetRefresh, stopFleetRefresh, getFleetStatus } from '../fleet-resource-cache.js';
import router from '../routes/infra-status.js';

const endpoint = vi.hoisted(() => ({ url: '' }));
vi.mock('../machine-registry.js', async original => ({
  ...await original(), workerBridgeUrlFor: () => endpoint.url,
  MACHINES: [{id: 'us-mac-m4', machineRole: 'primary'}],
}));

function fixture(t) {
  const dataRoot = fs.mkdtempSync(join(tmpdir(), 'studio-daily-'));
  t.onTestFinished(() => fs.rmSync(dataRoot, {recursive:true, force:true}));
  const worktrees = join(dataRoot, 'worktrees');
  const runtime = join(dataRoot, 'runtime');
  for (const dir of [worktrees, runtime, join(dataRoot, 'state')]) fs.mkdirSync(dir);
  fs.writeFileSync(join(worktrees, 'private-directory-name'), 'data');
  const profileFile = join(dataRoot,'profile.json');
  const managed = join(dataRoot, 'managed');
  fs.mkdirSync(managed);
  fs.writeFileSync(profileFile, JSON.stringify({worktree_root:managed, brain_url:'http://127.0.0.1:1'}));
  return {dataRoot, worktrees, runtime, profileFile, profileUid:process.getuid()};
}

it('仅按同机相邻 UTC 日比较，重启读回当天唯一告警，陈旧和缺失不同', async t => {
  const roots = fixture(t);
  const start = Date.parse('2026-01-31T23:59:00Z');
  const alerts = [];
  async function sample(minutes, available) {
    const now = start + minutes * 60_000;
    let result;
    await studio.collect({roots, now}, (report, notify) => {
      if (notify) alerts.push(report);
      result = report;
    }, () => ({blocks: 100, bsize: 1024 ** 3, bavail: available}));
    return result;
  }
  expect((await sample(0, 80)).deltaBytes).toBeNull();
  const first = await sample(1, 70);
  expect(first).toMatchObject({status:'fresh', alert:true, deltaBytes:10 * 1024 ** 3});
  expect(await sample(31, 60)).toEqual(first);
  expect(alerts).toEqual([first]);
  expect(studio.projectStudioDisk(first, start + 2 * 86400000).status).toBe('stale');
  expect(await sample(2881, 20)).toMatchObject({deltaBytes:null, alert:false});
  for (const bad of [null, {...first, machineId:'other'}, {...first, agents:[{agent:'/private',bytes:1}]}]) {
    expect(studio.projectStudioDisk(bad, start + 60000)).toEqual({status:'missing'});
  }
});

it('Worker 首次健康响应不等扫描，后台实测磁盘后由 Brain 周期缓存送达机器看板接口', async t => {
  const roots = fixture(t);
  const machineId = 'us-mac-m4';
  const task_id = randomUUID();
  const run_id = randomUUID();
  const repo = 'perfectuser21/cecelia';
  const brain = express().use(express.json()).use('/api/brain/infra-status/studio-owners', studioOwners({
    query: async (_sql,[ids]) => ({rows:ids.includes(task_id) ? [{id:task_id, owner_role:'cto', repo}] : []}),
  })).listen(0,'127.0.0.1');
  await once(brain, 'listening');
  t.onTestFinished(async () => {
    brain.closeAllConnections();
    await new Promise(resolve => brain.close(resolve));
  });
  const managed = join(roots.dataRoot, 'managed');
  fs.writeFileSync(roots.profileFile, JSON.stringify({
    worktree_root:managed, brain_url:'http://127.0.0.1:' + brain.address().port,
  }));
  const tree = join(managed, 'registered-products', repo, task_id, run_id, 'repository');
  const run = join(roots.dataRoot, 'coding-runs', task_id, run_id);
  for (const dir of [tree,run]) fs.mkdirSync(dir,{recursive:true});
  const artifact = join(tree, 'private-task');
  fs.writeFileSync(artifact, Buffer.alloc(8192, 1));
  const record = join(run, 'request.json');
  fs.writeFileSync(record, JSON.stringify({task_id,run_id,repo,machine_id:machineId}), {mode:0o600});
  await seedExecutionDirectoryFixture({machineIds:[machineId]});
  const server = worker.createFleetWorkerServer({
    machineId, platform:'darwin', studioRoots: roots, studioVolume: roots.dataRoot,
    probeHealth: () => ({
      machine_id: machineId, observed_at: new Date().toISOString(),
      resources: {cpu_cores:8, memory_bytes:16 * 1024 ** 3, cpu_pressure_percent:20,
        memory_pressure_percent:20, disk_free_bytes:1000, disk_used_percent:12},
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(async () => {
    stopFleetRefresh();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  endpoint.url = 'http://127.0.0.1:' + server.address().port;
  const health = async () => (await (await fetch(endpoint.url + '/health')).json()).studio_disk;
  expect(await health()).toEqual({status:'missing'});
  await vi.waitFor(async () => expect((await health()).status).toBe('fresh'), {timeout:5000});
  startFleetRefresh();
  await vi.waitFor(() => expect(getFleetStatus()[0]?.online).toBe(true));
  const app = express().use('/api/brain/infra-status', router);
  const response = await request(app).get('/api/brain/infra-status/servers').expect(200);
  const report = response.body.servers[0].studioDisk;
  const {blocks, bsize} = fs.statfsSync(roots.dataRoot);
  expect(report).toEqual(await health());
  expect(report).toMatchObject({machineId, status:'fresh', totalBytes:blocks*bsize, partial:false});
  expect(report.agents).toEqual([{agent:'cto', bytes:(fs.statSync(artifact).blocks + fs.statSync(record).blocks) * 512}]);
  expect(report.unknownBytes).toBeGreaterThan(0);
  expect(JSON.stringify(report)).not.toContain('private');
}, 10000);

it('根目录恢复后同日可重新完成扫描，不重发增长告警', async t => {
  const roots = fixture(t);
  const now = Date.parse('2026-12-01T08:00:00Z');
  const reports = [], alerts = [];
  const publish = (report,notify) => {
    reports.push(report);
    if (notify) alerts.push(report);
  };
  await studio.collect({roots, now:now-86400000}, publish, () => ({blocks:100,bsize:1024**3,bavail:90}));
  const disk = () => ({blocks:100,bsize:1024**3,bavail:40});
  await studio.collect({roots:{...roots, profileFile:join(roots.dataRoot,'missing')}, now}, publish, disk);
  expect(reports.at(-1)).toMatchObject({alert:true, partial:true});
  await studio.collect({roots,now:now+3600000}, publish, disk);
  expect(reports.at(-1)).toMatchObject({alert:true,partial:false});
  expect(alerts).toHaveLength(1);
});

it('批量归属请求超过每分钟上限时不会再次访问数据库', async () => {
  const query = vi.fn(async () => ({rows:[]}));
  const app = express().use(express.json()).use('/studio-owners', studioOwners({query}));
  const jobs = [{id:randomUUID(),repo:'perfectuser21/cecelia'}];
  for (let n=0;n<30;n++) await request(app).post('/studio-owners').send(jobs).expect(200, [null]);
  await request(app).post('/studio-owners').send(jobs).expect(429);
  expect(query).toHaveBeenCalledTimes(30);
});
