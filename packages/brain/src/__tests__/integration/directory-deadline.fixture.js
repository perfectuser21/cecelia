import pg from 'pg';
import { expect } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { DIRECTORY_LOCK, runDirectoryProjection } from '../../projection/directory-projector.js';
import { runtimeFixture, fixtureEntityId } from '../../projection/__tests__/directory-runtime.fixture.js';

export async function verifyDirectoryDeadline(observer, schema) {
  const f = runtimeFixture();
  const pool = new pg.Pool({ ...DB_DEFAULTS, max: 1, application_name: schema,
    options: `-c search_path=${schema} -c statement_timeout=6s -c jit=off` });
  const execute = budgetMs => runDirectoryProjection(pool, {
    token: 'test', notionReq: f.notionReq, batchSize: 1, budgetMs, bodies: null,
  });
  const cursor = async () => (await observer.query(
    "SELECT value_json FROM working_memory WHERE key='directory_projection_pending'"
  )).rows[0].value_json.cursor;
  try {
    await observer.query(`CREATE TABLE working_memory(key text PRIMARY KEY,value_json jsonb,updated_at timestamptz);
      INSERT INTO working_memory VALUES ('directory_projection_pending','{"cursor":1}',now())`);
    await observer.query("INSERT INTO projection_targets(target,enabled,config) VALUES('notion-directory',true,$1)", [{ ...f.config, value_stream_bindings: [] }]);
    await observer.query("INSERT INTO areas VALUES($1,'组织',$2)", [fixtureEntityId(21), fixtureEntityId(41)]);
    await observer.query("INSERT INTO capabilities VALUES($1,'能力','capability',$2,NULL)", [fixtureEntityId(23), fixtureEntityId(21)]);
    await observer.query('BEGIN; LOCK TABLE activity_cells IN ACCESS EXCLUSIVE MODE');
    const run = execute(500).catch(error => error);
    const result = await Promise.race([run, new Promise(resolve => setTimeout(() => resolve('仍在运行'), 2000))]);
    expect(result).toMatchObject({ code: '57014' });
    expect(pool.totalCount - pool.idleCount).toBe(0);
    expect((await observer.query(`SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND state='active'`, [schema])).rows).toEqual([]);
    expect((await observer.query('SELECT pg_try_advisory_xact_lock($1) AS free', [DIRECTORY_LOCK])).rows[0].free).toBe(true);
    expect(await cursor()).toBe(1);
    await observer.query('ROLLBACK');
    expect((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('6s');
    expect(await execute()).toMatchObject({ processed: 1, failed: 0 });
    expect(await cursor()).toBe(0);
    expect((await observer.query('SELECT entity_id FROM projection_links')).rows).toEqual([{ entity_id: fixtureEntityId(23) }]);
    expect((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('6s');
  } finally {
    await observer.query('ROLLBACK');
    await pool.end();
  }
}

export async function verifyDirectoryRollback(observer, schema) {
  const f = runtimeFixture();
  await observer.query("INSERT INTO projection_targets(target,enabled,config) VALUES('notion-directory',true,$1)", [f.config]);
  const pool = new pg.Pool({ ...DB_DEFAULTS, max: 1, options: `-c search_path=${schema} -c statement_timeout=300` });
  try {
    const run = runDirectoryProjection(pool, {
      token: 'test', notionReq: f.notionReq,
      async beforeSource({ client }) {
        await client.query('BEGIN');
        try {
          await client.query("INSERT INTO areas VALUES(gen_random_uuid(),'未完成',NULL)");
          await client.query('SELECT pg_sleep(1)');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      },
    });
    await expect(run).rejects.toMatchObject({ code: '57014' });
    expect((await pool.query('SELECT * FROM areas')).rows).toEqual([]);
    expect((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('300ms');
    expect((await observer.query('SELECT pg_try_advisory_xact_lock($1) AS free', [DIRECTORY_LOCK])).rows[0].free).toBe(true);
  } finally {
    await pool.end();
  }
}
