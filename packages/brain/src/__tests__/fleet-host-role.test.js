import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { seedExecutionDirectoryFixture } from './helpers/execution-directory-fixture.js';
import { directory } from '../execution-directory/directory.js';
import { getRemoteCapacity, getScriptHostStatus, getTotalEffectiveSlots, startFleetRefresh, stopFleetRefresh } from '../fleet-resource-cache.js';
import budget from '../routes/capacity-budget.js';
import infra from '../routes/infra-status.js';

const { ssh } = vi.hoisted(() => ({ ssh: vi.fn() }));
vi.mock('child_process', async importOriginal => ({ ...await importOriginal(), exec: ssh }));
vi.mock('../db.js', () => ({ default: { query: async () => ({ rows: [] }) } }));
vi.mock('../capacity.js', () => ({ getMaxStreams: () => 8 }));
const app = express().use(infra).use(budget);
const publish = rows => directory.refresh({ pool: { query: async () => ({ rows }) } });
let nodes;

beforeEach(async () => {
  nodes = structuredClone((await seedExecutionDirectoryFixture()).nodes);
  nodes[2].grants = nodes[0].grants;
  nodes.push({ ...nodes[0], canonical_id: 'vps-hk', state: 'pending', endpoints: { worker: 'http://pending.test' } });
  await publish(nodes);
  vi.stubGlobal('fetch', async url => {
    const node = nodes.find(n => String(url).startsWith(n.endpoints.worker + '/'));
    return { ok: true, json: async () => ({
      schema_version: 'fleet-node-health/v1', machine_id: node.canonical_id, observed_at: new Date().toISOString(),
      resources: { disk_free_bytes: 40 * 1024 ** 3, disk_used_percent: 40, cpu_cores: 18,
        memory_bytes: 128 * 1024 ** 3, cpu_pressure_percent: 10, memory_pressure_percent: 10 },
    }) };
  });
  ssh.mockImplementation((cmd, opts, done) => done(null, { stdout: [
    '---HOSTNAME---', 'sample', '---UNAME---', 'Darwin arm64', '---CPUCOUNT---', '8',
  ].join('\n') }));
});

afterEach(() => {
  stopFleetRefresh();
  vi.unstubAllGlobals();
});

it('健康的西安和待验香港节点不增加编程容量，授权失效立即归零', async () => {
  startFleetRefresh();
  await vi.waitFor(() => expect(nodes.every(n => getScriptHostStatus(n.canonical_id)?.online)).toBe(true));
  const primary = getRemoteCapacity('us-mac-m4').effectiveSlots;
  expect(primary).toBeGreaterThan(0);
  expect(getTotalEffectiveSlots()).toBe(primary);
  const { body } = await request(app).get('/capacity-budget').expect(200);
  expect(body.total_slots).toBe(primary);
  expect(body.fleet.find(n => n.id === 'xian-mac-m4').effective_slots).toBeGreaterThan(0);
  for (const revoked of [{ state: 'disabled' }, { machine_status: 'inactive' }, { endpoints: {} }]) {
    await publish([{ ...nodes[0], ...revoked }, ...nodes.slice(1)]);
    expect(getTotalEffectiveSlots()).toBe(0);
  }
  for (const repo_scope of [[], ['perfectuser21/zenithjoy-workspace']]) {
    const grants = nodes[0].grants.map(grant => ({ ...grant, repo_scope }));
    await publish([{ ...nodes[0], grants }, ...nodes.slice(1)]);
    expect(getTotalEffectiveSlots()).toBe(0);
  }
  nodes[0].grants = [{ surface: 'managed_script', state: 'active' }, ...nodes[0].grants.map(g => ({ ...g, expires_at: new Date(0).toISOString() }))];
  await publish(nodes);
  expect(getTotalEffectiveSlots()).toBe(0);
  expect(getRemoteCapacity('us-mac-m4').effectiveSlots).toBe(0);
  expect(getScriptHostStatus('us-mac-m4').online).toBe(true);
});

it.each([
  ['managed-coding-workspace', 'perfectuser21/zenithjoy-workspace'],
  ['managed-coding-toonflow', 'perfectuser21/zenithjoy-toonflow'],
  ['managed-coding-registered', 'example-owner/product'],
])('独立授权 %s 也能使用主机额度，重复授权不叠加', async (profile_id, repo) => {
  const host = nodes[0];
  const grant = { ...host.grants.find(g => g.profile_id === 'managed-coding'), profile_id, repo_scope: [repo] };
  startFleetRefresh();
  await vi.waitFor(() => expect(getTotalEffectiveSlots()).toBeGreaterThan(0));
  const slots = getTotalEffectiveSlots();
  await publish([{ ...host, grants: [...host.grants, grant] }]);
  expect(getTotalEffectiveSlots()).toBe(slots);
  await publish([{ ...host, grants: [grant] }]);
  expect(getTotalEffectiveSlots()).toBe(slots);
  expect((await request(app).get('/capacity-budget').expect(200)).body.total_slots).toBe(slots);
  for (const invalid of [
    { account_id: 'team1' }, { evidence_task_id: 'other-task' }, { repo_scope: [repo, 'example-owner/extra'] },
    { repo_scope: ['perfectuser21/cecelia'] }, { state: 'disabled' }, { expires_at: new Date(0).toISOString() },
  ]) {
    await publish([{ ...host, grants: [{ ...grant, ...invalid }] }]);
    expect(getTotalEffectiveSlots()).toBe(0);
  }
});

it('没有主机额度时预算不能借用调度 VPS', async () => {
  await publish([]);
  startFleetRefresh();
  const { body } = await request(app).get('/capacity-budget').expect(200);
  expect(body).toMatchObject({ total_slots: 0, daily_capacity: 0, weekly_capacity: 0 });
});

it('西安两台 Mac 按独立 SSH 采样，主力机缺 Worker 不借用宿主', async () => {
  await publish([]);
  startFleetRefresh();
  const { body } = await request(app).get('/servers').expect(200);
  const xian = body.servers.filter(n => n.id.startsWith('xian-mac-'));
  expect(xian).toHaveLength(2);
  for (const host of xian) {
    expect(host).toMatchObject({ status: 'online', hostname: 'sample' });
    expect(host.role).not.toContain('Codex');
  }
  expect(body.servers.find(n => n.id === 'us-mac-m4').status).toBe('offline');
  ssh.mockImplementation((cmd, opts, done) => done(null, { stdout: '' }));
  const failed = await request(app).get('/servers').expect(200);
  expect(failed.body.servers.filter(n => n.id.startsWith('xian-mac-')).every(n => n.status !== 'online')).toBe(true);
});
