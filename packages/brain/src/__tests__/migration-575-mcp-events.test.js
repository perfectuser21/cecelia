import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { eventCatalog } from '../lib/mcp-events.js';

const sql = readFileSync(new URL('../../migrations/575_mcp_events.sql', import.meta.url), 'utf8');
const director = readFileSync(new URL('../../../mcp-readonly/director.js', import.meta.url), 'utf8');

describe('migration 575 MCP Events', () => {
  it('persists subscriptions, stable events and idempotent bounded attempts', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mcp_event_subscriptions');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mcp_events');
    expect(sql).toContain('PRIMARY KEY(subscription_id,event_id)');
    expect(sql).toContain('attempt_count BETWEEN 0 AND 5');
  });

  it('emits from the real task status write transaction', () => {
    expect(sql).toContain('AFTER UPDATE OF status,result,pr_merged_at ON tasks');
    expect(sql).toContain("'result_state','readable'");
    expect(sql).toContain("pg_notify('mcp_event_ready',event_id)");
    expect(sql).toContain("'task.decision_required'");
    expect(sql).toContain("'task.result_ready'");
  });

  it('keeps the runtime catalog and SQL constraints aligned', () => {
    const names = eventCatalog().map(event => event.name).sort();
    const checks = [...sql.matchAll(/event_name IN \(([^)]+)\)/g)].map(match =>
      [...match[1].matchAll(/'([^']+)'/g)].map(value => value[1]).sort());
    expect(checks.length).toBeGreaterThanOrEqual(2);
    expect(checks.every(values => JSON.stringify(values) === JSON.stringify(names))).toBe(true);
    const directorEnum = /name: z\.enum\(\[([^\]]+)\]\)/.exec(director);
    expect(directorEnum).not.toBeNull();
    expect([...directorEnum[1].matchAll(/'([^']+)'/g)].map(value => value[1]).sort()).toEqual(names);
  });
});
