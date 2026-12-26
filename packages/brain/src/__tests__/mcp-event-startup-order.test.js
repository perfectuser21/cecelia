import { describe, expect, it, vi } from 'vitest';
import { startMcpEventsAfterMigrations } from '../mcp-event-startup.js';

describe('MCP event startup ordering', () => {
  it('starts the dispatcher only after migrations have completed', async () => {
    const calls = [];
    let releaseMigration;
    const migration = new Promise(resolve => { releaseMigration = () => { calls.push('migrated'); resolve(); }; });
    const starting = startMcpEventsAfterMigrations({
      migrations: migration,
      pool: {},
      encryptionKey: Buffer.alloc(32, 7).toString('base64'),
      startDispatcher: vi.fn(async () => { calls.push('dispatcher'); return async () => {}; }),
    });
    await Promise.resolve();
    expect(calls).toEqual([]);
    releaseMigration();
    const stop = await starting;
    expect(calls).toEqual(['migrated', 'dispatcher']);
    await expect(stop()).resolves.toBeUndefined();
  });

  it('does not start or mark ready when migrations fail or the key is invalid', async () => {
    const startDispatcher = vi.fn();
    await expect(startMcpEventsAfterMigrations({ migrations: Promise.reject(Error('migration failed')),
      pool: {}, encryptionKey: Buffer.alloc(32).toString('base64'), startDispatcher })).rejects.toThrow('migration failed');
    expect(startDispatcher).not.toHaveBeenCalled();
    await expect(startMcpEventsAfterMigrations({ migrations: Promise.resolve(), pool: {},
      encryptionKey: 'invalid', startDispatcher })).rejects.toThrow('mcp_events_encryption_key_invalid');
    expect(startDispatcher).not.toHaveBeenCalled();
    const stop = await startMcpEventsAfterMigrations({ migrations: Promise.resolve(), pool: {},
      encryptionKey: '', startDispatcher });
    await expect(stop()).resolves.toBeUndefined();
  });
});
