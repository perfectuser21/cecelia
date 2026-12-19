import {expect, it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {readWorkspaceObservations} from '../../lib/workspace-candidate-observations.js';
import {migrationTable} from '../fixtures/minimum-definition-schema.js';
import {privateFixtureDatabase} from '../fixtures/private-fixture-db.js';
import {sha, fixture, seal} from '../fixtures/workspace-candidate.js';

it('真实 PostgreSQL 仅采信每机最新观测，不得回退旧成功或在同一时刻猜选', async () => {
  const {db, close} = await privateFixtureDatabase('wscandidate', async client => {
    for (const table of ['release_versions', 'release_observations']) {
      await client.query(migrationTable('515_release_definition_evidence.sql', table));
    }
  });
  async function install(row) {
    const {release, observation} = seal(row);
    await db.query('INSERT INTO release_versions SELECT * FROM jsonb_populate_record(null::release_versions,$1)',
      [{...release, actor:'fixture', release_key:randomUUID(), request_sha256:'f'.repeat(64), created_at:observation.observed_at}]);
    await db.query('INSERT INTO release_observations SELECT * FROM jsonb_populate_record(null::release_observations,$1)',
      [{...observation, created_at:observation.observed_at}]);
  }
  const read = () => readWorkspaceObservations(db,sha);
  try {
    await install(fixture('mmv'));
    await expect(read()).rejects.toThrow();
    await install(fixture('xian-m4'));
    expect((await read()).hosts.map(item=>item.target)).toEqual(['mmv','xian-m4']);
    await install(fixture('mmv'));
    await expect(read()).rejects.toThrow();
    const later = fixture('mmv');
    later.observation.observed_at = later.observation.payload.observed_at = '2026-12-19T02:00:00.000Z';
    await install(later);
    expect((await read()).hosts[0].observation_id).toBe(later.observation.id);
    const drift = fixture('mmv');
    drift.observation.observed_at = drift.observation.payload.observed_at = '2026-12-19T03:00:00.000Z';
    drift.observation.payload.components.pop();
    await install(drift);
    await expect(read()).rejects.toThrow();
  } finally { await close(); }
});
