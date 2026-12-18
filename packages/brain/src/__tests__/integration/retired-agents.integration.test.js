import { expect, it, vi } from 'vitest';
import pool from '../../db.js';
import { runOpsNotionPush } from '../../notion-push-sync.js';
import { notionReq } from '../../recurring-notion-sync.js';

vi.mock('../../recurring-notion-sync.js', () => ({ getToken: () => 'fixture', notionReq: vi.fn() }));

it('退役代理只同步既有页的状态，缺页不重建，失败批次不阻塞其他代理', async () => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`
      SET LOCAL search_path TO pg_temp;
      CREATE TEMP TABLE ops_agents(
        id bigserial PRIMARY KEY, host_alias text DEFAULT 'fixture', agent_type text DEFAULT 'worker',
        source text, status text, name text, meta jsonb DEFAULT '{}', notion_id text,
        notion_digest text DEFAULT 'prior', notion_synced_at timestamptz, updated_at timestamptz DEFAULT now()
      );
      INSERT INTO ops_agents(source,status,name,notion_id)
        SELECT 'openclaw','offline','old-' || i,'gone-' || i FROM generate_series(1,10) i;
      INSERT INTO ops_agents(source,status,name,notion_id) VALUES
        ('openclaw','offline','unbound',NULL), ('openclaw','offline','parent','history'),
        ('openclaw','offline','changed','changed'), ('launchd','active','live',NULL),
        ('launchd','offline','other','other');
      UPDATE ops_agents SET meta='{"orchestrates":["live"]}' WHERE name='parent';
    `);
    const facade = {
      async query(sql, params) {
        if (/\bops_agents\b/.test(sql)) return db.query(sql, params);
        return { rows: sql.includes('ops_notion_dbs') ? [{ value_json: { graph_db: 'graph' } }] : [] };
      },
    };
    const calls = [];
    const compact='0123456789abcdef0123456789abcdef';
    let receipt;
    notionReq.mockImplementation(async (_token, path, method, body) => {
      if (!path.startsWith('/pages')) return { properties: {} };
      calls.push([method, path, body.properties]);
      if (path === '/pages/'+compact) return receipt;
      if (path.startsWith('/pages/gone-')) throw new Error('Notion PATCH → 404');
      if (path === '/pages/changed') await db.query("UPDATE ops_agents SET notion_id='replacement' WHERE name='changed'");
      return { id: path.split('/')[2] || 'new-page', properties: body.properties };
    });
    for (let i = 0; i < 3; i++) expect(await runOpsNotionPush(facade)).toEqual({ ok: true });
    expect(calls.filter(([method]) => method === 'POST')).toHaveLength(1);
    expect(calls.filter(([, path]) => path === '/pages/history')).toEqual([
      ['PATCH', '/pages/history', { Status: { select: { name: 'offline' } } }],
    ]);
    expect(calls.some(([, path]) => path === '/pages/replacement')).toBe(true);
    expect(calls.some(([, path, props]) => path === '/pages/other' && props.Name)).toBe(true);
    const { rows } = await db.query('SELECT name, notion_id, notion_synced_at IS NOT NULL AS synced FROM ops_agents ORDER BY id');
    expect(rows.slice(0, 10).every((r, i) => !r.synced && r.notion_id === 'gone-' + (i + 1))).toBe(true);
    expect(rows.slice(10).map(r => [r.notion_id, r.synced])).toEqual([
      [null, false], ['history', true], ['replacement', true], ['new-page', true], ['other', true],
    ]);
    await db.query("DELETE FROM ops_agents WHERE name LIKE 'old-%'");
    await db.query("INSERT INTO ops_agents(source,status,name,notion_id) VALUES ('openclaw','offline','verify',$1)",[compact]);
    for (const result of [
      null, {id:'other',properties:{Status:{select:{name:'offline'}}}},
      {id:compact,properties:{Status:{select:{name:'active'}}}},
      {id:compact,in_trash:true,properties:{Status:{select:{name:'offline'}}}},
    ]) {
      receipt=result;
      await runOpsNotionPush(facade);
      expect((await db.query("SELECT notion_synced_at,notion_digest FROM ops_agents WHERE name='verify'")).rows)
        .toEqual([{notion_synced_at:null,notion_digest:'prior'}]);
    }
    receipt={id:'01234567-89ab-cdef-0123-456789abcdef',properties:{Status:{select:{name:'offline'}}}};
    await runOpsNotionPush(facade);
    await runOpsNotionPush(facade);
    expect(calls.filter(([,path])=>path==='/pages/'+compact)).toHaveLength(5);
    expect((await db.query("SELECT notion_synced_at FROM ops_agents WHERE name='verify'")).rows[0].notion_synced_at).not.toBeNull();
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
