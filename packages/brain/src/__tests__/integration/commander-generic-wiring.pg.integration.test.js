import { afterEach, expect, it } from 'vitest';
import { parse } from 'acorn';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import * as yaml from 'js-yaml';
import serverSource from '../../../server.js?raw';
import {readPublishedPilotWorkflow} from '../../../../../scripts/ci/__tests__/fixtures/pilot-published-git.mjs';
const releaseWorkflowSource=readPublishedPilotWorkflow().toString('utf8');
import { createReleasesRouter } from '../../routes/releases.js';
import { createWorkflowCommanderRouter } from '../../routes/workflow-commander.js';
import { digest, makeEnvelope } from '../../lib/commander-v2-contract.js';
import { writeControl } from '../../lib/commander-v2-store.js';
import { startRun } from '../../lib/task-run.js';
import { createRelease, recordReleaseObservation } from '../../lib/release-index.js';
import { releaseEvidenceDatabase } from '../fixtures/release-evidence-db.js';
import { withLegacyNames } from '../fixtures/minimum-definition-schema.js';

let fixture;
const roots = [], originalToken = process.env.CECELIA_INTERNAL_TOKEN;
afterEach(async () => {
  await fixture?.close(); fixture = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (originalToken === undefined) delete process.env.CECELIA_INTERNAL_TOKEN;
  else process.env.CECELIA_INTERNAL_TOKEN = originalToken;
});
function mountedEndpoint() {
  const ast = parse(serverSource, { ecmaVersion: 'latest', sourceType: 'module' });
  const source = ast.body.find(node => node.type === 'ImportDeclaration' && node.source.value === './src/routes/workflow-commander.js');
  const builder = source?.specifiers.find(node => node.imported?.name === 'createWorkflowCommanderRouter')?.local.name;
  expect(builder).toBeTruthy();
  const mounts = ast.body.filter(node => node.type === 'ExpressionStatement').map(node => node.expression)
    .filter(node => node.type === 'CallExpression' && node.callee.object?.name === 'app' && node.callee.property?.name === 'use'
      && node.arguments[1]?.type === 'CallExpression' && node.arguments[1].callee.name === builder);
  expect(mounts).toHaveLength(1);
  expect(mounts[0].arguments[1].arguments.map(node => node.name)).toEqual(['pool']);
  expect(mounts[0].arguments[0].value).toBe('/api/brain/workflow-commander');
  return mounts[0].arguments[0].value;
}
it.each(['agent', 'shell'])('正式server挂载的HTTP回调按冻结 %s 处理旧结果，重放不重复，旧owner零写入', async activityExecutor => {
  fixture = await releaseEvidenceDatabase({ activityExecutor }); const db = fixture.db;
  await db.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result jsonb,ADD COLUMN IF NOT EXISTS task_type text,ADD COLUMN IF NOT EXISTS claimed_by text,ADD COLUMN IF NOT EXISTS claimed_at timestamptz,ADD COLUMN IF NOT EXISTS executor_kind text');
  await db.query(readFileSync(new URL('../../../migrations/268_task_events.sql', import.meta.url), 'utf8'));
  await db.query('DROP TABLE spans CASCADE');
  for (const file of ['495_vs_model_spans.sql', '514_span_occurrences.sql', '516_span_definition_provenance.sql']) {
    await withLegacyNames(db, () => db.query(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), 'utf8')));
  }
  const release = (await createRelease(db, { ...fixture.releaseInput, environment: 'production' })).release;
  const observation = (await recordReleaseObservation(db, release.id, { ...fixture.observationInput, environment: 'production' }, { trustedCollector: 'fixture-collector' })).observation;
  const definition = fixture.runInput(release, observation); delete definition.source_kind; delete definition.external_origin;
  const contract = { key: 'report', input_schema: { type: 'object' }, resources: {}, recovery: { max_attempts: 1, total_timeout_sec: 1200, cleanup_timeout_sec: 60, retry_safe: false } };
  const id = randomUUID();
  await db.query("INSERT INTO tasks(id,title,status,task_type,payload) VALUES($1,'报告正式回调','queued','workflow_dispatch',$2)", [id, { commander_protocol: 'commander-v2', workflow_key: 'report', workflow_input: {}, workflow_definition: definition }]);
  const task=(await db.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  const envelope=makeEnvelope(task,definition,contract,undefined,new Date());
  await startRun({taskId:id,runId:envelope.run_id,source:'workflow-commander-v2',definition:envelope.definition,context:{commander_envelope:envelope}},{pool:db});
  await writeControl(db,id,{phase:'running',envelope,last_seq:0,execution_stopped:false,launch_state:'sent',history:[]});
  await db.query("UPDATE tasks SET status='in_progress',claimed_by='workflow-commander-v2',claimed_at=NOW(),executor_kind='openclaw-agent',payload=payload||jsonb_build_object('run_id',$2::text) WHERE id=$1",[id,envelope.run_id]);
  const event = { protocol: envelope.protocol, run_id: envelope.run_id, attempt: envelope.attempt, owner_epoch: envelope.owner_epoch, seq: 1, type: 'started', data: { session: 'http-child' } };
  process.env.CECELIA_INTERNAL_TOKEN = 'fixture-http-only';
  const app = express(), mount = mountedEndpoint(); app.use(mount, createWorkflowCommanderRouter(db));
  const endpoint = `${mount}/tasks/${id}/events`;
  const events = async () => (await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='commander_feedback'", [id])).rows;
  expect((await request(app).post(endpoint).send(event)).status).toBe(401);
  expect(await events()).toHaveLength(0);
  const send = body => request(app).post(endpoint).set('X-Internal-Token', 'fixture-http-only').send(body);
  expect((await send(event)).status).toBe(200);
  expect((await send(event)).body.duplicate).toBe(true);
  expect(await events()).toHaveLength(1);
  expect((await db.query('SELECT result FROM tasks WHERE id=$1', [id])).rows[0].result.workflow_control.last_seq).toBe(1);
  expect((await send({ ...event, seq: 2, owner_epoch: 0 })).status).toBe(409);
  expect(await events()).toHaveLength(1);

  const expected = envelope.definition.expected_path.find(item => !item.step_id);
  expect(expected).toBeTruthy();
  const completed = { ...event, seq: 2, type: 'activity_completed', data: {
    reference_id: expected.reference_id, activity_id: expected.activity_id,
    started_at: '2026-10-13T00:00:00Z', ended_at: '2026-10-13T00:01:00Z',
    outcome: 'completed', evidence: [{ ref: 'legacy:original' }],
  } };
  const accepted = await send(completed);
  if (activityExecutor === 'shell') {
    expect(accepted.status, accepted.body.error).toBe(422);
    expect(accepted.body.code).toBe('COMMANDER_CONTRACT');
    expect(await events()).toHaveLength(1);
    expect((await db.query('SELECT result FROM tasks WHERE id=$1', [id])).rows[0].result.workflow_control.last_seq).toBe(1);
    expect((await db.query('SELECT 1 FROM spans WHERE run_id=$1', [envelope.run_id])).rows).toHaveLength(0);
    const corrected = { ...completed, data: { ...completed.data, outcome: 'pass' } };
    expect((await send(corrected)).status).toBe(200);
    expect((await db.query('SELECT outcome FROM spans WHERE run_id=$1', [envelope.run_id])).rows).toEqual([{ outcome:'pass' }]);
    return;
  }
  expect(accepted.status, accepted.body.error).toBe(200);
  expect(accepted.body).toMatchObject({ accepted: true, seq: 2 });
  const spans = (await db.query('SELECT outcome,reference_id FROM spans WHERE run_id=$1', [envelope.run_id])).rows;
  expect(spans).toEqual([{ outcome: 'unknown', reference_id: expected.reference_id }]);
  const original = (await events()).map(row => row.payload).find(payload => payload.seq === 2);
  expect(original).toEqual({ ...completed, sha256: digest(completed) });
  expect((await send(completed)).body).toMatchObject({ duplicate: true, seq: 2 });
  expect((await send({ ...completed, seq: 3, owner_epoch: 0 })).status).toBe(409);
  expect(await events()).toHaveLength(2);
  expect((await db.query('SELECT count(*)::int AS count FROM spans WHERE run_id=$1', [envelope.run_id])).rows[0].count).toBe(1);
});
it('历史固定发布workflow前置脚本接受登记scope，拒绝跨仓、未知scope和非当前main', () => {
  const workflow = yaml.load(releaseWorkflowSource), job = workflow.jobs.snapshot;
  expect(job.if).toBe("github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')");
  expect(workflow.jobs.verify.needs).toBe('snapshot');
  const root = mkdtempSync(join(tmpdir(), 'commander-pilot-guard-')); roots.push(root);
  writeFileSync(join(root, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_MAIN"\n', { mode: 0o700 });
  const sha = 'a'.repeat(40), repo = 'perfectuser21/zenithjoy-workspace';
  const run = extra => spawnSync('bash', ['-c', job.steps[0].run], { env: { PATH: `${root}:/usr/bin:/bin`, SOURCE_REPO: repo, CALLER_REPO: repo, HEAD: sha, CALLER_SHA: sha, MAP_SCOPE: 'commander-generic', FIXTURE_MAIN: sha, ...extra }, encoding: 'utf8' });
  expect(run({}).status).toBe(0);
  for (const extra of [{ MAP_SCOPE: 'unregistered' }, { CALLER_REPO: 'elsewhere/repo' }, { CALLER_SHA: 'b'.repeat(40) }, { FIXTURE_MAIN: 'b'.repeat(40) }]) expect(run(extra).status).not.toBe(0);
});

it('正式release HTTP入口与真实Postgres接受按完整SHA隔离的staging环境',async()=>{
 fixture=await releaseEvidenceDatabase();const environment=`staging:${'a'.repeat(40)}`;
 process.env.CECELIA_INTERNAL_TOKEN='fixture-http-only';
 const app=express();app.use(express.json());app.use('/releases',createReleasesRouter({pool:fixture.db}));
 const response=await request(app).post('/releases').set('X-Internal-Token','fixture-http-only').send({...fixture.releaseInput,environment});
 expect(response.status).toBe(201);expect(response.body.release.environment).toBe(environment);
 const readback=(await fixture.db.query('SELECT environment FROM release_versions WHERE id=$1',[response.body.release.id])).rows[0];
 expect(readback.environment).toBe(environment);
});
