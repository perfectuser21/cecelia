import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sql = readFileSync(new URL('../../migrations/575_mcp_events.sql', import.meta.url), 'utf8');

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
});
