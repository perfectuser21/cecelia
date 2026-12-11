import { expect, it, vi } from 'vitest';
import { projectionSnapshot } from '../notion-projection-snapshot.js';

const row = {id:'run',snapshot_updated_at:'2020-01-01 00:00:00.123456+00'};
it.each(['reject','malformed'])('加锁结果不确定时销毁连接：%s', async kind => {
  const client={query:vi.fn(),release:vi.fn()};
  if(kind==='reject') client.query.mockRejectedValue(Error('lost response'));
  else client.query.mockResolvedValue({rows:[{}]});
  const guard=projectionSnapshot({connect:async()=>client},'task_runs',row);
  await expect(guard.acquire()).rejects.toThrow(); await guard.release();
  expect(client.release.mock.calls[0][0]).toBeInstanceOf(Error);
});
it('连接失败时不会错误释放连接', async () => {
  const pool={connect:vi.fn().mockRejectedValue(Error('connect failed'))};
  const guard=projectionSnapshot(pool,'task_runs',row);
  await expect(guard.acquire()).rejects.toThrow('connect failed'); await guard.release();
});
