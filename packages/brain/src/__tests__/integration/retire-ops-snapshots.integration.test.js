import { readFileSync, existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import pool from '../../db.js';

const migration = new URL('../../../migrations/569_retire_openclaw_snapshots.sql', import.meta.url);

it('旧来源停采后退出路由和活动清单，保留历史关联且重跑不改时间', async () => {
  const db = await pool.connect();
  try {
    await db.query(`
      SET search_path TO pg_temp;
      CREATE TEMP TABLE schema_version(version text PRIMARY KEY, description text, applied_at timestamptz);
      CREATE TEMP TABLE ops_agents(id int, source text, status text, updated_at timestamptz,
        last_seen_at timestamptz DEFAULT '2026-12-13', notion_id text DEFAULT 'agent', note_manual text DEFAULT '人工');
      CREATE TEMP TABLE ops_schedule_entries(id bigint PRIMARY KEY, source text, active boolean, enabled boolean,
        updated_at timestamptz, last_run_at timestamptz DEFAULT '2026-12-13', workflow_id text DEFAULT '关联',
        notion_id text DEFAULT 'schedule', owner_manual text DEFAULT '负责人');
      CREATE TEMP TABLE runs(id int PRIMARY KEY, schedule_entry_id bigint
        REFERENCES ops_schedule_entries(id) ON DELETE SET NULL, outcome text);
      INSERT INTO ops_agents(id, source, status, updated_at) VALUES
        (1,'openclaw','active','2000-01-01'),(2,'openclaw','offline','2000-01-01'),(3,'launchd','active','2000-01-01');
      INSERT INTO ops_schedule_entries(id, source, active, enabled, updated_at) VALUES
        (1,'openclaw',true,true,'2000-01-01'),(2,'openclaw',true,false,'2000-01-01'),
        (3,'openclaw',false,true,'2000-01-01'),(4,'gha',true,true,'2000-01-01');
      INSERT INTO runs VALUES (1,1,'success'), (2,1,'failed'), (3,2,'success'), (4,3,'success'), (5,4,'success');
    `);
    const snapshot = async () => ({
      agents: (await db.query('SELECT * FROM ops_agents ORDER BY id')).rows,
      schedules: (await db.query('SELECT * FROM ops_schedule_entries ORDER BY id')).rows,
      runs: (await db.query('SELECT * FROM runs ORDER BY id')).rows,
      versions: (await db.query('SELECT * FROM schema_version')).rows,
    });
    const before = await snapshot();
    const sql = existsSync(migration) ? readFileSync(migration, 'utf8') : 'SELECT 1';
    await db.query(sql);
    const after = await snapshot();
    expect(after.agents.filter(a => a.status === 'active').map(a => a.source)).toEqual(['launchd']);
    expect(after.schedules.filter(s => s.active).map(s => s.source)).toEqual(['gha']);
    for (const row of [before.agents[0], ...before.schedules.slice(0, 2)]) {
      const agent = 'status' in row;
      const saved = (agent ? after.agents : after.schedules)[row.id - 1];
      expect(saved.updated_at.getTime()).toBeGreaterThan(row.updated_at.getTime());
      Object.assign(row, agent ? { status: 'offline' } : { active: false }, { updated_at: saved.updated_at });
    }
    expect(after.agents).toEqual(before.agents);
    expect(after.schedules).toEqual(before.schedules);
    expect(after.runs).toEqual(before.runs);
    expect(after.versions.map(v => v.version)).toEqual(['569']);
    await db.query(sql);
    expect(await snapshot()).toEqual(after);
  } finally {
    db.release(true);
  }
});
