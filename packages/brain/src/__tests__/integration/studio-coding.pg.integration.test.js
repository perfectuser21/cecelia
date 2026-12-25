import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { getRemoteCapacity } from '../../fleet-resource-cache.js';
import { getSlotStatus, calculateSlotBudget } from '../../slot-allocator.js';

const db = vi.hoisted(() => ({ client: null }));
vi.mock('../../db.js', () => ({ default: { query: (...args) => db.client.query(...args) } }));
vi.mock('../../executor.js', () => ({
  MAX_SEATS: 12, PHYSICAL_CAPACITY: 12, getEffectiveMaxSeats: () => 12,
  getBudgetCap: () => ({}), getActiveProcesses: () => [], getActiveProcessCount: () => 0,
  checkServerResources: () => ({ effectiveSlots: 12, metrics: { max_pressure: 0.1 } }),
}));
vi.mock('../../fleet-resource-cache.js', () => ({
  getRemoteCapacity: vi.fn(), getFleetStatus: () => [], getTotalEffectiveSlots: () => 12,
}));

it('槽位接口和派发共用主机预算，只统计受管编程', async () => {
  expect(['cecelia_test', 'cecelia_scratch']).toContain(DB_DEFAULTS.database);
  const client = db.client = new pg.Client(DB_DEFAULTS);
  await client.connect();
  try {
    await client.query(`
      CREATE TEMP TABLE tasks AS TABLE public.tasks WITH NO DATA;
      ALTER TABLE tasks ALTER COLUMN id SET DEFAULT gen_random_uuid(),
        ALTER COLUMN status SET DEFAULT 'in_progress',
        ALTER COLUMN payload SET DEFAULT '{"executor":"codex"}';
      INSERT INTO tasks(task_type,executor_kind) SELECT 'dev','headed-session' FROM generate_series(1,20);
      INSERT INTO tasks(task_type,executor_kind) SELECT 'codex_dev','external-worker' FROM generate_series(1,4);
      INSERT INTO tasks(task_type,executor_kind,status) VALUES
        ('codex_dev','external-worker','completed'), ('code_review','codex-review-local','in_progress'),
        ('codex_dev','headed-session','in_progress'), ('research','external-worker','in_progress')`);
    for (const online of [true, false]) {
      getRemoteCapacity.mockImplementation(id => id === 'us-mac-m4'
        ? { online: true, effectiveSlots: 8 } : { online, effectiveSlots: 2 });
      expect((await getSlotStatus()).codex).toEqual({ running: 4, max: 5, available: true });
      expect((await calculateSlotBudget()).managedCoding).toEqual({ running: 4, max: 5, available: true });
    }
    getRemoteCapacity.mockImplementation(id => ({ online: id !== 'us-mac-m4', effectiveSlots: 5 }));
    expect((await getSlotStatus()).codex).toEqual({ running: 4, max: 0, available: false });
  } finally {
    await client.end();
  }
});
