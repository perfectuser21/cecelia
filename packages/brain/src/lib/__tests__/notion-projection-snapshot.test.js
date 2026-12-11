import { describe, expect, it, vi } from 'vitest';
import { projectionSnapshot } from '../notion-projection-snapshot.js';
import { pushRegisteredRows } from '../notion-projection-engine.js';

const row = { id:'run', snapshot_updated_at:'2020-01-01 00:00:00.123456+00' };
function setup({ locked=true, current=true, unlock=true, unlockError } = {}) {
  const client = { release:vi.fn(), query:vi.fn(async sql => {
    if (sql.includes('pg_try_advisory_lock')) return { rows:[{locked}] };
    if (sql.includes('pg_advisory_unlock')) {
      if (unlockError) throw unlockError;
      return { rows:[{unlocked:unlock}] };
    }
    if (sql.startsWith('SELECT id')) return { rows:current ? [{id:'run'}] : [] };
    return { rows:[] };
  }) };
  return { client, pool:{connect:vi.fn(async()=>client)} };
}
describe('投影快照连接', () => {
  it('锁竞争时不查询行，归还连接', async () => {
    const {client,pool}=setup({locked:false}); const guard=projectionSnapshot(pool,'task_runs',row);
    expect(await guard.acquire()).toBe(false); await guard.release();
    expect(client.query).toHaveBeenCalledTimes(1); expect(client.release).toHaveBeenCalledWith(undefined);
  });
  it('旧快照释放已持有的锁，原样比较微秒', async () => {
    const {client,pool}=setup({current:false}); const guard=projectionSnapshot(pool,'task_runs',row);
    expect(await guard.acquire()).toBe(false); await guard.release();
    expect(client.query.mock.calls[1][1][1]).toBe(row.snapshot_updated_at);
    expect(client.query.mock.calls[2][0]).toContain('pg_advisory_unlock');
    expect(client.release).toHaveBeenCalledWith(undefined);
  });
  it.each([false, new Error('unlock failed')])('解锁失败时销毁连接 %s', async failure => {
    const {client,pool}=setup(typeof failure==='boolean'?{unlock:failure}:{unlockError:failure});
    const guard=projectionSnapshot(pool,'task_runs',row); expect(await guard.acquire()).toBe(true); await guard.release();
    expect(client.release.mock.calls[0][0]).toBeInstanceOf(Error);
  });
  it('查询失败后仍释放已取得的锁', async () => {
    const {client,pool}=setup(); const original=client.query.getMockImplementation();
    client.query.mockImplementation(async (...args)=>{if(args[0].startsWith('SELECT id'))throw Error('query failure');return original(...args);});
    const guard=projectionSnapshot(pool,'task_runs',row);
    await expect(guard.acquire()).rejects.toThrow('query failure'); await guard.release();
    expect(client.query.mock.calls.at(-1)[0]).toContain('pg_advisory_unlock');
    expect(client.release).toHaveBeenCalledWith(undefined);
  });
  it('默认路径沿用原连接与原 SQL', async () => {
    const pool={ query:vi.fn(async()=>({rows:[]})), connect:vi.fn() };
    const stat=await pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows:[{id:'run'}],
      buildProps:()=>({}),notionReq:async()=>({id:'page'})});
    expect(stat.created).toBe(1);expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query.mock.calls[0][0]).toContain('notion_synced_at = NOW()');
    expect(pool.query.mock.calls[0][1]).toHaveLength(3);
  });
});
