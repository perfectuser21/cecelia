import { test, expect } from 'vitest';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { once } from 'node:events';
import usage from './studio-usage.cjs';
import { studioOwners } from '../../src/routes/studio-owners.js';
import studio from './studio-disk.cjs';
import { ROLES } from '../../src/role-registry.js';

const bytes = file => fs.statSync(file).blocks * 512;
function put(file, data = Buffer.alloc(16384, 9)) {
  fs.writeFileSync(file, data, {mode:0o600});
  return bytes(file);
}

async function fixture(t) {
  const base = fs.mkdtempSync(join(tmpdir(), 'studio-'));
  const dataRoot = join(base, 'data');
  const managed = join(base, 'managed');
  const worktrees = join(dataRoot, 'worktrees');
  const runtime = join(dataRoot, 'runtime');
  const profileFile = join(base, 'config.json');
  const tasks = new Map();
  const calls = [];
  const db = {offline:false, query:async (_sql,[ids]) => {
    calls.push(ids.length);
    if (db.offline) throw Error('offline');
    return {rows:ids.map(id => tasks.get(id)).filter(Boolean)};
  }};
  const server = express().use(express.json()).post('/api/brain/infra-status/studio-owners',
    studioOwners(db)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(base, {recursive:true, force:true});
  });
  for (const dir of [worktrees, runtime, managed]) fs.mkdirSync(dir, {recursive:true});
  put(profileFile, JSON.stringify({worktree_root:managed, brain_url:'http://127.0.0.1:' + server.address().port}));
  const roots = {dataRoot, worktrees, runtime, profileFile, profileUid:process.getuid()};
  function run(role, family='coding-runs', machine='us-mac-m4') {
    const task = randomUUID(), id = randomUUID();
    const dir = join(dataRoot, family, task, id);
    const repo = 'perfectuser21/cecelia';
    const tree = join(managed, 'registered-products', repo, task, id);
    for (const root of [dir, tree]) fs.mkdirSync(root, {recursive:true});
    const record = put(join(dir,'request.json'), JSON.stringify({
      task_id:task, run_id:id, machine_id:machine, repo, branch:'cp-test', request_nonce:randomUUID(), account_id:'private',
    }));
    tasks.set(task, {id:task, owner_role:role, repo, payload:{executor:'codex',current_run_id:id}});
    return {dir, tree, record};
  }
  return {run, roots, managed, db, calls, tasks};
}

test('同一执行工具的两个责任 Agent 分列，QA 与开发汇总，硬链接只算未知一次，软链接不跟随', async t => {
  expect([...usage.ROLES].sort()).toEqual(Object.keys(ROLES).sort());
  const {run,roots,managed} = await fixture(t);
  const a = run('cto'), b = run('vp_qa'), c = run('cto', 'poteto-qa-runs');
  const cto = a.record + c.record + put(join(a.tree, 'private')) + put(join(c.dir, 'qa'));
  const qa = b.record + put(join(b.tree, 'private'));
  const shared = put(join(a.dir,'shared'));
  fs.linkSync(join(a.dir,'shared'), join(b.tree,'shared'));
  fs.symlinkSync(managed, join(b.tree,'link'));
  const unknown = put(join(c.tree,'no-coding-request'));
  expect(await usage.scanUsage({...roots, runtime:roots.worktrees})).toEqual({
    agents:[{agent:'cto',bytes:cto},{agent:'vp_qa',bytes:qa}],
    unknownBytes:shared + unknown, partial:false,
  });
});

test('缺失、异机、工具名、私有字段和无证据目录均不能归属，损坏记录只影响局部', async t => {
  const {run,roots} = await fixture(t);
  const valid = run('cpo');
  let unknownBytes = put(join(roots.runtime, 'codex'));
  for (const a of [run('cto','coding-runs','other'), run(null), run('codex'), run('/private')]) {
    unknownBytes += a.record + put(join(a.tree,'data'));
  }
  const broken = run('cto');
  unknownBytes += put(join(broken.dir,'request.json'),'oops');
  expect(await usage.scanUsage(roots)).toEqual({
    agents:[{agent:'cpo',bytes:valid.record}], unknownBytes, partial:true,
  });
});

test('批量查询责任角色，重启后只重查归属，不重扫已有快照，同日最多三次', async t => {
  const {run,roots,db,calls,managed,tasks} = await fixture(t);
  for (let i=0;i<101;i++) run('cto');
  const [first,second] = [...tasks.keys()];
  tasks.delete(first);
  tasks.get(second).repo = 'other/repo';
  const now = Date.parse('2026-12-03T00:00:00Z');
  let report;
  const collect = hour => studio.collect({roots,now:now+hour*3600000,volume:managed}, r => { report=r; });
  db.offline = true;
  await collect(0);
  expect(report.partial).toBe(true);
  const before = report.unknownBytes;
  put(join(managed,'after-snapshot'));
  await collect(0.1);
  expect(calls).toEqual([100]);
  db.offline = false;
  await collect(1);
  expect(calls).toEqual([100,100,1]);
  expect(report.partial).toBe(false);
  expect(report.agents[0].bytes + report.unknownBytes).toBe(before);
  expect(report.unknownBytes).toBeGreaterThan(0);
  db.offline = true;
  for (const hour of [24,25,26,27]) await collect(hour);
  expect(calls.slice(3)).toEqual([100,100,100]);
  expect(report.partial).toBe(true);
});
