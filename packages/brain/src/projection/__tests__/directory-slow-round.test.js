import { expect, it, vi } from 'vitest';
import { runDirectoryProjection } from '../directory-projector.js';
import { runtimeFixture, fixtureEntityId } from './directory-runtime.fixture.js';

function directory(layer) {
  const f = runtimeFixture();
  f.config.value_stream_bindings = [];
  Object.assign(f.source, {
    areas: [], journeys: [], activities: [], workflows: [], refs: [], steps: [], map_nodes: [], run_records: [],
  });
  f.source[layer] = Array.from({ length: 25 }, (_, i) => ({
    id: fixtureEntityId(500 + i), key: 'k' + i, name: '目录' + i,
    activity_key: 'k' + i, capability_key: 'cap', contract: {},
  }));
  return f;
}

it.each(['activities', 'workflows'])('慢请求下分轮核验全部 %s 页面，正文不丢失', async layer => {
  const f = directory(layer);
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const notionReq = (...args) => {
    now += 650;
    return f.notionReq(...args);
  };
  try {
    const ready = () => f.links.length === 25 && (layer !== 'workflows' ||
      f.links.every(link => f.blocks.get(link.external_id)?.some(b => b.type === 'toggle')));
    for (let i = 0; i < 12 && !ready(); i++) {
      const start = now;
      const result = await runDirectoryProjection(f.pool, { token: 'test', notionReq, bodies: null });
      expect(now - start).toBeLessThan(60000);
      expect(result.failed).toBe(0);
      if (!ready()) {
        expect(result.status).toBe('partial');
        expect(result.deferred).toBeGreaterThan(0);
      } else {
        expect(result.deferred).toBe(0);
      }
    }
    expect(ready()).toBe(true);
    expect(new Set(f.links.map(link => link.external_id)).size).toBe(25);
    expect(f.pages.size).toBe(27);
  } finally {
    clock.mockRestore();
  }
});

it('快轮仍核验 25 页，正文失败次轮补写，人工内容保留且下一批继续推进', async () => {
  const f = directory('workflows');
  f.source.workflows.push({ id: fixtureEntityId(600), key: 'next', name: '下一批' });
  let failedPage;
  const notionReq = async (...args) => {
    if (!failedPage && args[1].startsWith('/blocks/') && args[2] === 'PATCH') {
      failedPage = args[1].split('/')[2];
      throw new Error('正文故障');
    }
    return f.notionReq(...args);
  };
  const execute = () => runDirectoryProjection(f.pool, { token: 'test', notionReq, bodies: null });
  expect(await execute()).toMatchObject({ processed: 25, failed: 1 });
  const note = { id: 'manual', type: 'paragraph', paragraph: { rich_text: [] } };
  f.blocks.set(failedPage, [note]);
  expect(await execute()).toMatchObject({ processed: 1, failed: 0 });
  expect(f.links).toHaveLength(26);
  expect(f.blocks.get(failedPage)).toContain(note);
  expect(f.blocks.get(failedPage).filter(b => b.type === 'toggle')).toHaveLength(1);
  expect(f.memory.get('directory_projection_pending')).toMatchObject({ cursor: 0, body_pending: [] });
});

it('跨轮正文写入前重新核实页面身份，拒绝覆盖已改绑页面', async () => {
  const f = directory('workflows');
  const execute = () => runDirectoryProjection(f.pool, { token: 'test', notionReq: f.notionReq, bodies: null });
  await execute();
  const link = f.links[0];
  const target = f.pages.get(link.external_id);
  const state = f.memory.get('directory_projection_pending');
  state.body_pending = [link.entity_id];
  state.batch_left = 0;
  target.properties['Brain ID'] = { rich_text: [{ text: { content: fixtureEntityId(999) } }] };
  f.writes.length = 0;
  expect(await execute()).toMatchObject({ processed: 0, failed: 1 });
  expect(f.writes).toEqual([]);
  expect(f.memory.get('directory_projection_pending').body_pending).toContain(link.entity_id);
});

it('第 14 页突发超时，重试从第 14 页开始并补齐同一批的 12 页', async () => {
  const f = directory('activities');
  const execute = notionReq => runDirectoryProjection(f.pool, { token: 'test', notionReq, bodies: null });
  await execute(f.notionReq);
  const pages = f.links.map(link => '/pages/' + link.external_id);
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await expect(execute((...args) => {
      if (args[1] === pages[13]) now += 60000;
      return f.notionReq(...args);
    })).rejects.toThrow(/预算/);
  } finally {
    clock.mockRestore();
  }
  expect(f.memory.get('directory_projection_pending').cursor).toBe(13);
  const reads = [];
  const result = await execute((...args) => {
    if (pages.includes(args[1])) reads.push(args[1]);
    return f.notionReq(...args);
  });
  expect(result).toMatchObject({ processed: 12, failed: 0, deferred: 0 });
  expect(reads).toEqual(pages.slice(13));
  expect(f.memory.get('directory_projection_pending').cursor).toBe(0);
});

it('第一阶段建页后中断，重试找回原页并读回跨层关系', async () => {
  const f = runtimeFixture();
  const run = notionReq => runDirectoryProjection(f.pool, { token: 'test', notionReq, bodies: null });
  let now = Date.now(), created;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await expect(run(async (...args) => {
      const result = await f.notionReq(...args);
      if (args[1] === '/pages' && args[3].parent.database_id === f.dbs.activities) {
        created = result.id;
        now += 60000;
      }
      return result;
    })).rejects.toThrow(/预算/);
  } finally {
    clock.mockRestore();
  }
  expect(created).toBeTruthy();
  expect(f.links).toHaveLength(0);
  expect(await run(f.notionReq)).toMatchObject({ failed: 0, deferred: 0 });
  expect(f.pages.size).toBe(6);
  const workflow = f.links.find(link => link.entity_id === fixtureEntityId(24));
  expect(f.pages.get(created).properties['所属流程'].relation).toEqual([{ id: workflow.external_id }]);
  expect(f.links.find(link => link.entity_id === fixtureEntityId(25)).external_id).toBe(created);
});
