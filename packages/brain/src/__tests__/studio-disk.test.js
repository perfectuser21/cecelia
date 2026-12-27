import { randomUUID } from 'node:crypto';
import attempts from '../../scripts/fleet-worker/attempt-runner.cjs';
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
  return {dataRoot, worktrees, runtime};
}

it('仅按同机相邻 UTC 日比较，重启读回当天唯一告警，陈旧和缺失不同', t => {
  const roots = fixture(t);
  const start = Date.parse('2026-01-31T23:59:00Z');
  const alerts = [];
  function sample(minutes, available) {
    const now = start + minutes * 60_000;
    let result;
    studio.collect({roots, now}, (report, notify) => {
      if (notify) alerts.push(report);
      result = report;
    }, () => ({blocks: 100, bsize: 1024 ** 3, bavail: available}));
    return result;
  }
  expect(sample(0, 80).deltaBytes).toBeNull();
  const first = sample(1, 70);
  expect(first).toMatchObject({status:'fresh', alert:true, deltaBytes:10 * 1024 ** 3});
  expect(sample(31, 60)).toEqual(first);
  expect(alerts).toEqual([first]);
  expect(studio.projectStudioDisk(first, start + 2 * 86400000).status).toBe('stale');
  expect(sample(2881, 20)).toMatchObject({deltaBytes:null, alert:false});
  for (const bad of [null, {...first, machineId:'other'}, {...first, agents:[{agent:'/private',bytes:1}]}]) {
    expect(studio.projectStudioDisk(bad, start + 60000)).toEqual({status:'missing'});
  }
});

it('Worker 首次健康响应不等扫描，后台实测磁盘后由 Brain 周期缓存送达机器看板接口', async t => {
  const roots = fixture(t);
  const machineId = 'us-mac-m4';
  const attempt_id = randomUUID();
  const run_id = randomUUID();
  const tree = join(roots.worktrees, attempt_id);
  fs.mkdirSync(tree);
  const artifact = join(tree, 'private-task');
  fs.writeFileSync(artifact, Buffer.alloc(8192, 1));
  const store = attempts.createFileAttemptStateStore({stateRoot: join(roots.dataRoot, 'state')});
  await store.save({
    attempt_id, run_id, worker_id: machineId, provider: 'codex',
    workspace: {owner: {attempt_id, run_id}, path: tree, admin_path: join(roots.worktrees, '.admin', attempt_id + '.git')},
  });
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
  expect(report.agents).toEqual([{agent:'codex', bytes:fs.statSync(artifact).blocks * 512}]);
  expect(report.unknownBytes).toBeGreaterThan(0);
  expect(JSON.stringify(report)).not.toContain('private');
}, 10000);
