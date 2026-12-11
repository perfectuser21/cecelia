import { afterEach, expect, it } from 'vitest';
import { qaAuthorRaceFixture } from '../helpers/qa-author-race-fixture.js';
import { queryWithQaGuard } from '../../lib/qa-author-mutation.js';

let setup;
afterEach(async () => { if (setup) await setup.fixture.close(); });

it('不匹配作者回队时持有父任务锁，阻止并发修改父候选', async () => {
  setup = await qaAuthorRaceFixture();
  const { db, subject, snapshot } = setup;
  let release, reached;
  const gate = new Promise(resolve => { release = resolve; });
  const locked = new Promise(resolve => { reached = resolve; });
  const delayedPool = { connect: async () => {
    const client = await db.connect(), query = client.query.bind(client);
    client.query = async (...args) => {
      if (String(args[0]).startsWith('UPDATE tasks SET status')) { reached(); await gate; }
      return query(...args);
    };
    return client;
  } };
  const pending = queryWithQaGuard(delayedPool, snapshot,
    "UPDATE tasks SET status='queued' WHERE id=$1 AND xmin::text=$2", [snapshot.id,snapshot.task_version]);
  const contender = await db.connect();
  try {
    await locked;
    await contender.query('BEGIN');
    await contender.query("SET LOCAL lock_timeout='100ms'");
    await expect(contender.query('UPDATE tasks SET result=$2 WHERE id=$1', [subject.parent.id,subject.parent.result]))
      .rejects.toMatchObject({ code:'55P03' });
    await contender.query('ROLLBACK');
  } finally {
    release(); contender.release();
  }
  expect((await pending).rowCount).toBe(1);
});
