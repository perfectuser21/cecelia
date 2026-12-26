import { expect, it, vi } from 'vitest';
import { PROBES, getProbeResults } from '../packages/brain/src/capability-probe.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../packages/brain/src/db.js', () => ({ default: { query } }));

it('不再检查反刍与每日合并的时效，旧探针记录仍按原样返回', async () => {
  const history = [{ payload: { probes: [
    { name: 'rumination', ok: false, detail: 'loop_dead' },
    { name: 'consolidation', ok: true, detail: '48h_consolidations=1' },
  ] } }];
  query.mockResolvedValue({ rows: history });
  expect(PROBES.map(p => p.name)).not.toContain('rumination');
  expect(PROBES.map(p => p.name)).not.toContain('consolidation');
  expect(await getProbeResults(1)).toEqual(history);
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("event_type = 'capability_probe'"), [1]);
});
