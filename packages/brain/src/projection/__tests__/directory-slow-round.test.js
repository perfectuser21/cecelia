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
    }
    expect(ready()).toBe(true);
    expect(new Set(f.links.map(link => link.external_id)).size).toBe(25);
    expect(f.pages.size).toBe(27);
  } finally {
    clock.mockRestore();
  }
});
