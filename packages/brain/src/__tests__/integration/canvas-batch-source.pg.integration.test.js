import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import pool from '../../db.js';
import { DB_DEFAULTS } from '../../db-config.js';
import { createImplementationCiRouter } from '../../routes/implementation-ci.js';

const source = {
  scope_key: 'zenithjoy-toonflow',
  repo: 'zenithjoy-toonflow',
  adapter_key: 'canvas-batch-source-v1',
  adapter_config: {
    source_repo: 'perfectuser21/zenithjoy-toonflow',
    source_revision: '4c6075e767188fd7f3031ec3a5f253ce7849127c',
  },
};

let http;
let server;
beforeAll(async () => {
  expect(['cecelia_test', 'cecelia_scratch']).toContain(DB_DEFAULTS.database);
  const identity = await pool.query('SELECT current_database() AS name');
  expect(identity.rows[0].name).toBe(DB_DEFAULTS.database);
  const app = express();
  app.use(express.json());
  app.use('/api/brain/implementation-ci', createImplementationCiRouter({ pool }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  http = request(server);
});
afterAll(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end();
});

it('通过正式仓库入口登记固定 Canvas 批量混剪来源', async () => {
  const result = await http.post('/api/brain/implementation-ci/repositories').send(source);
  expect(result.status, JSON.stringify(result.body)).toBe(201);
});
