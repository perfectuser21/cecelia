import { expect, it, vi } from 'vitest';
import pool from '../../db.js';
import { runOpsNotionPush } from '../../notion-push-sync.js';
import { notionReq } from '../../recurring-notion-sync.js';
vi.mock('../../recurring-notion-sync.js', () => ({ getToken: () => 'fixture', notionReq: vi.fn() }));

it('只同步已绑定的退役排程状态，失败或并发换页不确认，不重建旧页', async () => {
  const db = await pool.connect();
  try {
    await db.query(`
      SET search_path TO pg_temp;
      CREATE TEMP TABLE ops_schedule_entries (
        id serial PRIMARY KEY, source text, active boolean, notion_id text, registered_via text,
        updated_at timestamptz DEFAULT '2026-12-13 10:00:00.123456+00',
        notion_synced_at timestamptz, notion_digest text DEFAULT 'active', note_manual text DEFAULT '保留');
      INSERT INTO ops_schedule_entries(source,active,notion_id) VALUES
        ('openclaw',false,'old'),('openclaw',false,'gone'),('openclaw',false,'moved'),
        ('openclaw',true,'online'),('openclaw',false,NULL),('gha',false,'other');
    `);
    await db.query("UPDATE ops_schedule_entries SET notion_synced_at=now() WHERE active");
    const online = (await db.query('SELECT * FROM ops_schedule_entries WHERE active')).rows[0];
    const facade = {
      query(sql, params) {
        if (sql.includes('ops_schedule_entries')) return db.query(sql, params);
        if (sql.includes('ops_notion_dbs')) return { rows: [{ value_json: { graph_db: 'graph' } }] };
        return Promise.resolve({ rows: [] });
      },
    };
    const request = vi.fn(async (_token, path, method, body) => {
      if (path === '/pages/gone') throw Object.assign(new Error('页面不存在'), { status: 404 });
      if (path === '/pages/moved') await db.query("UPDATE ops_schedule_entries SET notion_id='replacement' WHERE id=3");
      return { id: path.split('/').pop(), properties: body.properties };
    });
    notionReq.mockImplementation(async (...args) => args[1].startsWith('/pages/')
      ? request(...args) : { properties: {} });
    expect(await runOpsNotionPush(facade)).toEqual({ ok: true });
    expect(request.mock.calls.map(c => c[1]).sort()).toEqual(['/pages/gone','/pages/moved','/pages/old']);
    for (const call of request.mock.calls) {
      expect(call.slice(2)).toEqual(['PATCH', { properties: { Status: { select: { name: 'offline' } } } }]);
    }
    const { rows } = await db.query('SELECT * FROM ops_schedule_entries ORDER BY id');
    expect(rows.map(r => r.notion_id)).toEqual(['old','gone','replacement','online',null,'other']);
    expect(rows.map(r => r.notion_synced_at !== null)).toEqual([true,false,false,true,false,false]);
    expect(rows[3]).toEqual(online);
    expect(rows.every(r => r.note_manual === '保留')).toBe(true);
    expect(rows[0].notion_digest).not.toBe('active');
    expect(rows[1].notion_digest).toBe('active');
    request.mockClear();
    expect(await runOpsNotionPush(facade)).toEqual({ ok: true });
    expect(request.mock.calls.map(c => c[1]).sort()).toEqual(['/pages/gone','/pages/replacement']);
    const compact='0123456789abcdef0123456789abcdef';
    await db.query("INSERT INTO ops_schedule_entries(source,active,notion_id) VALUES ('openclaw',false,$1)",[compact]);
    for (const receipt of [
      null, {id:'wrong',properties:{Status:{select:{name:'offline'}}}},
      {id:compact,properties:{}}, {id:compact,properties:{Status:{select:{name:'online'}}}},
      {id:compact,archived:true,properties:{Status:{select:{name:'offline'}}}},
    ]) {
      request.mockClear().mockResolvedValue(receipt);
      await runOpsNotionPush(facade);
      expect(request.mock.calls.map(c=>c[1])).toContain('/pages/'+compact);
      expect((await db.query('SELECT notion_synced_at, notion_digest FROM ops_schedule_entries WHERE notion_id=$1',[compact])).rows)
        .toEqual([{notion_synced_at:null,notion_digest:'active'}]);
    }
    request.mockClear().mockResolvedValue({id:'01234567-89ab-cdef-0123-456789abcdef',properties:{Status:{select:{name:'offline'}}}});
    await runOpsNotionPush(facade);
    expect((await db.query('SELECT notion_synced_at FROM ops_schedule_entries WHERE notion_id=$1',[compact])).rows[0].notion_synced_at).not.toBeNull();
    request.mockClear();
    await runOpsNotionPush(facade);
    expect(request.mock.calls.map(c=>c[1])).not.toContain('/pages/'+compact);
    await db.query("INSERT INTO ops_schedule_entries(source,active,notion_id) SELECT 'openclaw',false,'retry-'||n FROM generate_series(1,11) n");
    request.mockClear().mockImplementation(async () => { throw new Error('页面不可用'); });
    await runOpsNotionPush(facade);
    expect(request).toHaveBeenCalledTimes(10);
    await runOpsNotionPush(facade);
    expect(new Set(request.mock.calls.map(c => c[1])).size).toBe(12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      request.mockClear().mockImplementation(async () => {
        clock.mockReturnValue(91_000);
        throw new Error('慢响应');
      });
      await runOpsNotionPush(facade);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  } finally {
    db.release(true);
  }
});
