import { afterEach, expect, it } from 'vitest';
import { privateFixtureDatabase } from '../fixtures/private-fixture-db.js';
import { createActionsWriterTables } from '../fixtures/actions-writer-pg.js';
import { queueRepositoryOnboarding } from '../../cron/repository-onboarding.js';

let fixture;
afterEach(async () => fixture?.close());

it('已有地图不派新单；并发发现、失败重试仅在正式路由留下一个可执行只读 research 和收据', async () => {
  fixture = await privateFixtureDatabase('repointake', async db => {
    await createActionsWriterTables(db);
    await db.query(`CREATE TABLE map_projection_runs(id int PRIMARY KEY,scope_key text,status text);
      CREATE TABLE map_projection_nodes(run_id int,node_type text);
      INSERT INTO map_projection_runs VALUES(1,'old','active'),(2,'new','superseded');
      INSERT INTO map_projection_nodes VALUES(1,'capability'),(2,'capability')`);
  });
  const repos = [{id: 11, source: 'perfectuser21/new', scope: 'new'},
    {id: 12, source: 'perfectuser21/old', scope: 'old'}];
  const db = fixture.createPool(4);
  const started = await Promise.all(Array.from({length: 4}, () => queueRepositoryOnboarding(db, repos)));
  expect(started.reduce((a,b) => a+b, 0)).toBe(1);
  expect(await queueRepositoryOnboarding(db, repos)).toBe(0);
  const {rows} = await db.query('SELECT * FROM tasks');
  expect(rows).toHaveLength(1);
  const [task] = rows;
  expect(task).toMatchObject({task_type: 'research', status: 'queued', trigger_source: 'discovery',
    payload: {work_kind: 'research', repository_onboarding: {github_id: 11, source_repo: repos[0].source, scope_key: 'new'}}});
  expect(task.description).not.toContain('figure-it-out');
  for (const step of ['/dev','Poteto Mode','默认分支','CI','地图草案','单仓','handoff.next_steps']) {
    expect(task.description).toContain(step);
  }
  const receipts = await db.query('SELECT task_id,source_id,canonical_task_type,impact_contract_required FROM work_routing_receipts');
  expect(receipts.rows).toEqual([{task_id:task.id,source_id:'github-repository-onboarding:11',
    canonical_task_type:'research',impact_contract_required:false}]);
  expect((await db.query('SELECT count(*)::int AS n FROM map_projection_runs')).rows[0].n).toBe(2);
});
