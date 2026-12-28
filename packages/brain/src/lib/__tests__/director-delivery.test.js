import { afterEach, expect, it, vi } from 'vitest';
import { directorMerge, verifyDirectorDelivery } from '../director-delivery.js';

afterEach(() => vi.unstubAllEnvs());

const task_id = 'f4d6d67e-98b8-4b6d-8b2a-bdc1791af6c2';
const project_id = 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
const head_sha = 'a'.repeat(40);
const merge = 'b'.repeat(40);
const url = 'https://github.com/perfectuser21/cecelia/pull/7424';
const pr = { url, headRefOid: head_sha, mergeCommit: { oid: merge }, mergedAt: '2025-01-01T00:00:00Z' };
const candidate = { task_id, head_sha, repo: 'perfectuser21/cecelia', pr_url: url, pr_number: 7424 };
const task = { id: task_id, project_id, result: { ship_candidate: candidate } };
const event = { merge_sha: merge, director_sha: merge, task_id, project_id, head_sha, pr_number: 7424, delivered_at: '2025-01-01T00:01:00Z',
  receipt_id: 'daa4e083-29be-4cce-b164-7c967b917aad' };
const changes = async () => true;
const verify = (events, version = merge) => verifyDirectorDelivery(task, pr, {
  changes, observe: async () => ({ version, events }),
});

it('只采信现役版本上同一项目任务在合并后的真实读取记录', async () => {
  await expect(verify([event])).resolves.toMatchObject({ director_delivery: {
    task_id, project_id, head_sha, merge_sha: merge, channel: 'project_task', receipt_id: event.receipt_id,
  } });
  await expect(verify([event], head_sha)).rejects.toMatchObject({ code: 'DIRECTOR_VERSION_MISMATCH' });
  await expect(verify([])).rejects.toMatchObject({ code: 'DIRECTOR_RESULT_READ_REQUIRED' });
});

it.each([{ merge_sha: undefined }, { director_sha: head_sha }, { merge_sha: head_sha }, { task_id: project_id }, { project_id: task_id }, { pr_number: 7423 }, { head_sha: merge },
  { delivered_at: '2024-12-31T23:59:59Z' }, { receipt_id: '' }])('拒绝错配或过期的读取 %j', async patch => {
  await expect(verify([{ ...event, ...patch }])).rejects.toMatchObject({ code: 'DIRECTOR_RESULT_READ_REQUIRED' });
});

it('无法查明变更或服务状态时不接受任务自报', async () => {
  const unavailable = async () => { throw Error('unavailable'); };
  const reported = { ...task, result: { ...task.result, director_delivery: event } };
  await expect(verifyDirectorDelivery(reported, pr, { changes: unavailable }))
    .rejects.toMatchObject({ code: 'DIRECTOR_SCOPE_UNKNOWN' });
  await expect(verifyDirectorDelivery(reported, pr, { changes, observe: unavailable }))
    .rejects.toMatchObject({ code: 'DIRECTOR_READBACK_UNAVAILABLE' });
});

it('无关提交不依赖 Director，来自 Director 的任务仍核对实际投递', async () => {
  const observe = vi.fn().mockResolvedValue({ version: head_sha, events: [{ ...event, director_sha: head_sha }] });
  const deps = { changes: async () => false, observe };
  expect(await verifyDirectorDelivery(task, pr, deps)).toBeNull();
  expect(observe).not.toHaveBeenCalled();
  const routed = { ...task, payload: { director_request: true } };
  expect((await verifyDirectorDelivery(routed, pr, deps)).director_delivery.director_sha).toBe(head_sha);
  expect(observe).toHaveBeenCalledWith(task.id);
});

it('只有原候选合并进主线时才给项目读取提供真实合并版本', async () => {
  const merged = { ...pr, state: 'MERGED', baseRefName: 'main', isCrossRepository: false };
  const read = vi.fn().mockResolvedValue(merged);
  expect(await directorMerge(task, read)).toEqual({ head_sha, pr_number: 7424, merge_sha: merge });
  expect(read).toHaveBeenCalledWith(url, 3500);
  for (const patch of [{ state: 'OPEN' }, { baseRefName: 'dev' }, { headRefOid: merge },
    { url: url + '0' }, { isCrossRepository: true }, { mergeCommit: null }]) {
    expect(await directorMerge(task, async () => ({ ...merged, ...patch }))).toBeNull();
  }
});

const grant = { task_id, project_id, head_sha, pr_number: candidate.pr_number };

it('历史无标记和自报授权不能替代服务端精确授权', async () => {
  const read = async () => ({ ...pr, state: 'MERGED', baseRefName: 'main', isCrossRepository: false });
  const automated = { ...event, mode: 'authorized_automation' };
  const claimed = { ...task, payload: { automation_allowed: true, director_automation_grants: [grant] } };
  const observe = async () => ({ version: merge, events: [automated] });
  for (const value of [undefined, 'invalid', '{}', '[]', ...[
    { project_id: task_id }, { task_id: project_id }, { head_sha: merge }, { pr_number: 7425 },
  ].map(patch => JSON.stringify([{ ...grant, ...patch }]))]) {
    vi.stubEnv('DIRECTOR_AUTOMATION_GRANTS', value);
    for (const row of [task, claimed]) {
      await expect(verifyDirectorDelivery(row, pr, { changes, observe }))
        .rejects.toMatchObject({ code: 'DIRECTOR_RESULT_READ_REQUIRED' });
      expect(await directorMerge(row, read)).not.toHaveProperty('automation_allowed');
    }
  }
  vi.stubEnv('DIRECTOR_AUTOMATION_GRANTS', JSON.stringify([grant]));
  expect(await directorMerge(task, read)).toMatchObject({ automation_allowed: true });
  await expect(verify([])).rejects.toMatchObject({ code: 'DIRECTOR_RESULT_READ_REQUIRED' });
});

it('自动投递只接续授权范围内的候选，不替原工作区签收', async () => {
  vi.stubEnv('DIRECTOR_AUTOMATION_GRANTS', JSON.stringify([grant]));
  const mode = 'authorized_automation';
  const automated = { ...event, mode };
  const observe = async () => ({ version: merge, events: [automated] });
  const result = await verifyDirectorDelivery(task, pr, { changes, observe });
  expect(result.director_delivery).toMatchObject({ mode, receipt_id: event.receipt_id, channel: 'project_task' });
  expect(result.director_delivery).not.toHaveProperty('read');
  for (const payload of [{ director_request: true }, { director_read_policy: 'original_workspace' },
    { director_read_policy: 'unknown' }]) {
    await expect(verifyDirectorDelivery({ ...task, payload }, pr, { changes, observe }))
      .rejects.toMatchObject({ code: 'DIRECTOR_RESULT_READ_REQUIRED' });
  }
  await expect(verify([{ ...event, mode: 'unknown' }])).rejects.toMatchObject({ code: 'DIRECTOR_RESULT_READ_REQUIRED' });
});

it('普通投递和自动投递并存时原请求仍匹配自己的真实投递', async () => {
  const events = [event, { ...event, mode: 'authorized_automation', receipt_id: project_id }];
  const original = { ...task, payload: { director_request: true } };
  const result = await verifyDirectorDelivery(original, pr, { changes, observe: async () => ({ version: merge, events }) });
  expect(result.director_delivery.receipt_id).toBe(event.receipt_id);
});

it.each(['original_workspace', 'unknown'])('未更新服务也必须履行读取合同 %s', async director_read_policy => {
  const row = { ...task, payload: { director_read_policy } };
  const deps = { changes: async () => false, observe: async () => ({ version: head_sha, events: [] }) };
  await expect(verifyDirectorDelivery(row, pr, deps)).rejects.toMatchObject({ code: 'DIRECTOR_RESULT_READ_REQUIRED' });
  deps.observe = async () => ({ version: head_sha, events: [{ ...event, director_sha: head_sha }] });
  expect((await verifyDirectorDelivery(row, pr, deps)).director_delivery.receipt_id).toBe(event.receipt_id);
});

it('合并尚未拉取时按两版根锁的实际 Director 依赖验收，缺证时保留原单', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(tmpdir() + '/director-readback-');
  try {
    vi.stubEnv('REPO_ROOT', dir);
    vi.stubEnv('PATH', dir + ':' + process.env.PATH);
    const before = 'c'.repeat(40);
    const lock = version => ({ packages: {
      'packages/mcp-readonly': { dependencies: { shared: '*' } },
      'node_modules/shared': { version },
      'packages/brain': { version: '2' },
    } });
    const setup = (files, parents, next) => {
      const replies = {
        ['commits/' + merge + '?per_page=100']: { sha: merge, files, parents },
        ['contents/package-lock.json?ref=' + before]: lock('1'),
        ['contents/package-lock.json?ref=' + merge]: next,
      };
      writeFileSync(dir + '/gh', '#!/usr/bin/env node\nconst replies=' + JSON.stringify(replies) +
        ';const path=process.argv.find(x=>x.startsWith("repos/perfectuser21/cecelia/"));' +
        'console.log(JSON.stringify(replies[path.slice("repos/perfectuser21/cecelia/".length)]))', { mode: 0o700 });
    };
    const files = ['package-lock.json'];
    const observe = vi.fn().mockResolvedValue({ version: head_sha, events: [] });
    const verifyRemote = () => verifyDirectorDelivery(task, pr, { observe });
    const unrelated = lock('1');
    unrelated.packages['packages/brain'].version = '3';
    setup(files, [before], unrelated);
    await expect(verifyRemote()).resolves.toBeNull();
    expect(observe).not.toHaveBeenCalled();
    setup(files, [before], lock('2'));
    await expect(verifyRemote()).rejects.toMatchObject({ code: 'DIRECTOR_VERSION_MISMATCH' });
    for (const args of [[files, [], unrelated], [files, [before], {}], [files, [before], { packages: {} }],
      [[...files, 'package.json'], [before], unrelated], [[...files, 'packages/mcp-readonly/director.js'], [before], unrelated]]) {
      setup(...args);
      await expect(verifyRemote()).rejects.toMatchObject({ code: 'DIRECTOR_SCOPE_UNKNOWN' });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
