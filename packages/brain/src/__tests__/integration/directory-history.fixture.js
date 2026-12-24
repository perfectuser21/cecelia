import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { loadDirectorySource } from '../../projection/directory-source.js';

export async function verifyDirectoryHistory(client) {
  const flow = randomUUID(), other = randomUUID();
  const [active, recent, boundary, expired] = Array.from({ length: 4 }, () => randomUUID());
  await client.query('BEGIN');
  await client.query('ALTER TABLE tasks ALTER COLUMN payload SET STORAGE EXTERNAL');
  await client.query("INSERT INTO workflows(id,name) VALUES ($1,'原流程'),($2,'关联流程')", [flow, other]);
  await client.query(`INSERT INTO tasks(id,title,status,created_at,payload)
    SELECT id, status, status, now()-age, jsonb_build_object('workflow_id',$5::text)
    FROM (VALUES ($1::uuid,'paused',interval '100 days'),($2::uuid,'completed',interval '100 days'),
      ($3::uuid,'completed',interval '30 days'),($4::uuid,'completed',interval '31 days')) cases(id,status,age)`,
  [active, recent, boundary, expired, flow]);
  await client.query(`INSERT INTO task_runs(id,run_id,task_id,workflow_id,started_at,ended_at,status)
    VALUES(gen_random_uuid(),'retry',$1,$2,now()-interval '7 days',now(),'success')`, [recent, other]);

  const touched = async () => {
    await client.query('ANALYZE tasks');
    let blocks;
    const source = await loadDirectorySource({ query: async sql => {
      const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      blocks = plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
      return client.query(sql);
    } });
    expect(source.task_records.map(t => [t.id, t.workflow_id]).sort()).toEqual(
      [[active, flow], [boundary, flow], [recent, flow], [recent, other]].sort());
    return blocks;
  };
  const before = await touched();
  const { rowCount } = await client.query(`INSERT INTO tasks(id,title,status,created_at,payload)
    SELECT gen_random_uuid(),'历史','completed',now()-interval '90 days',
      jsonb_build_object('workflow_id',$1::text,'extra',repeat('x',4096)) FROM generate_series(1,512)`, [flow]);
  expect(await touched() - before).toBeLessThan(rowCount);
}
