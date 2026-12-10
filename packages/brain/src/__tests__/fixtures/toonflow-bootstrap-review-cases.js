import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { verifyBootstrapTerminal } from './toonflow-bootstrap-terminal-cases.js';
import { createRoutedTask } from '../../work-routing-store.js';

const configScope = 'toonflow_coding_bootstrap';
const configV2Scope = 'toonflow_coding_bootstrap_v2';
const ciScope = 'toonflow_coding_ci_bootstrap';
const ciV2Scope = 'toonflow_coding_ci_bootstrap_v2';
const configPaths = ['.claude/skills/.skills-source.json', '.gitignore', 'AGENTS.md',
  'scripts/ensureCodingSkillsSource.sh', 'scripts/skillsSource.py'];
const configV2Paths = ['.claude/skills/skillsSource.json', '.gitignore', 'AGENTS.md',
  'scripts/ensureCodingSkillsSource.sh', 'scripts/skillsSource.ts'];
const ciPaths = ['.github/workflows/toonflow-poteto-qa.yml',
  '.github/workflows/scripts/toonflow-poteto-qa.mjs',
  '.github/workflows/scripts/__tests__/toonflow-poteto-qa.test.mjs'];

const ciV2Paths = ['.github/workflows/toonflowPotetoQa.yml', '.github/workflows/scripts/toonflowPotetoQa.mjs'];

export async function verifyToonflowBootstrap(context) {
  const profiles = [
    [configScope, configPaths], [configV2Scope, configV2Paths], [ciScope, ciPaths], [ciV2Scope, ciV2Paths],
  ];
  for (const [scope, paths] of profiles) {
    await verifyBootstrapScope(context, scope, paths, profiles.filter(([other]) => scope !== other));
  }
}

async function verifyBootstrapScope({
  http, post, taskPath, projectTaskBody, projectId, pool, token, physicalRepo, registry, node, base,
}, scope, paths, otherProfiles) {
  const master = 'f8833f683c00d435ccba748be157187fcd2d1233';
  const oldMaster = '23fae90c75b2b696bde7915eee326518d0648583';
  const payload = { headed_manual: true, branch: `cp-${scope.replaceAll('_', '-')}`, base_sha: master };
  const body = overrides => projectTaskBody({ title: 'Toonflow 中央开发技能配置 ' + randomUUID(),
    map_scope_hint: [scope], payload, ...overrides });

  const head = 'c'.repeat(40);
  const pr = 113;
  const candidate = { actor: 'isolated-toonflow-bootstrap', task_id: null, repo: physicalRepo,
    pr_number: pr, pr_url: `https://github.com/${physicalRepo}/pull/${pr}`, head_sha: head,
    pr_state: 'OPEN', merged: false, stage: 'candidate' };
  const pull = { number: pr, state: 'open', draft: false, merged: false,
    base: { ref: 'master', sha: master, repo: { full_name: physicalRepo } },
    head: { ref: payload.branch, sha: head, repo: { full_name: physicalRepo } } };
  const diff = { status: 'ahead', base_commit: { sha: master }, merge_base_commit: { sha: master },
    commits: [{ sha: head }], total_commits: 1, ahead_by: 1, behind_by: 0,
    files: [{ filename: 'apps/server/src/router.ts', status: 'modified' }] };
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'isolated-toonflow-fixture';
  let liveRef = { ref: 'refs/heads/master', object: { type: 'commit', sha: master } };
  const urls = new Map();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    expect(options.redirect).toBe('error');
    if (String(url) === `https://api.github.com/repos/${physicalRepo}/git/ref/heads/master`) {
      return liveRef ? Response.json(liveRef) : new Response(null, { status: 503 });
    }
    if (String(url) === `https://api.github.com/repos/${physicalRepo}/pulls/${pr}`) {
      expect(url).toBeInstanceOf(URL);
      expect(url.origin).toBe('https://api.github.com');
      expect(url.pathname).toBe(`/repos/${physicalRepo}/pulls/${pr}`);
      expect(url.search).toBe('');
      return Response.json(pull);
    }
    if (url === `https://api.github.com/repos/${physicalRepo}/compare/${master}...${head}?per_page=100`) return Response.json(diff);
    if (urls.has(String(url))) return Response.json(urls.get(String(url)));
    throw new Error('unexpected isolated GitHub request');
  });
  try {
    const task = await post(taskPath(), body(), 201);
    const { rows: [receipt] } = await pool.query('SELECT * FROM work_routing_receipts WHERE task_id=$1', [task.id]);
    expect(receipt).toMatchObject({
      repo: registry, pipeline: 'headed_development', map_scope: [scope],
      evidence: { base_sha: master, base_ref: 'refs/heads/master' },
    });
    expect(receipt.evidence.canvas_source_slice).toBeUndefined();
    expect(receipt.evidence.config_paths).toEqual(paths);
    const claim = await post(`/tasks/${task.id}/claim`, { claimer: 'isolated-toonflow-bootstrap' }, 200);
    expect(claim.executor_kind).toBe('headed-session');

    const update = result => http.patch(`/api/brain/engine-status/tasks/${task.id}`).set('X-Internal-Token', token).send(result);
    expect((await update({ status: 'in_progress' })).status).toBe(200);
    const noPr = await update({ status: 'completed_no_pr' });
    expect(noPr.status).toBe(409);
    expect(noPr.body.code).toBe('TOONFLOW_BOOTSTRAP_REQUIRES_PR');
    candidate.task_id = task.id;
    const rejected = await update({ result: { ship_candidate: candidate } });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(409);
    expect(rejected.body.code).toBe('canvas_diff_unverified');
    for (const [, [unrelatedPath]] of otherProfiles) {
      diff.files = [{ filename: unrelatedPath, status: 'added' }];
      expect((await update({ result: { ship_candidate: candidate } })).body.code).toBe('canvas_diff_unverified');
      diff.files = [{ filename: paths[0], status: 'renamed', previous_filename: unrelatedPath }];
      expect((await update({ result: { ship_candidate: candidate } })).body.code).toBe('canvas_diff_unverified');
    }
    if (scope === ciV2Scope) {
      const testPath = '.github/workflows/scripts/__tests__/toonflowPotetoQa.test.mjs';
      diff.files = [{ filename: testPath, status: 'added' }];
      expect((await update({ result: { ship_candidate: candidate } })).body.code).toBe('canvas_diff_unverified');
      diff.files = [{ filename: paths[0], status: 'renamed', previous_filename: testPath }];
      expect((await update({ result: { ship_candidate: candidate } })).body.code).toBe('canvas_diff_unverified');
    }
    diff.files = paths.map(filename => ({ filename, status: 'added' }));
    expect((await update({ result: { ship_candidate: { ...candidate, actor: 'other-actor' } } })).status).toBe(409);
    expect((await update({ result: { ship_candidate: { ...candidate, head_sha: 'a'.repeat(40) } } })).status).toBe(409);
    pull.head.repo.full_name = 'other/fork';
    expect((await update({ result: { ship_candidate: candidate } })).status).toBe(409);
    pull.head.repo.full_name = physicalRepo;
    pull.base.ref = 'main';
    const wrongBase = await update({ result: { ship_candidate: candidate } });
    expect(wrongBase.status).toBe(409);
    pull.base.ref = 'master';
    liveRef = { ...liveRef, object: { type: 'commit', sha: head } };
    expect((await update({ result: { ship_candidate: candidate } })).body.code).toBe('toonflow_bootstrap_master_stale');
    liveRef.object.sha = master;
    const omitted = await post(taskPath(), body({ payload: { headed_manual: true, branch: payload.branch } }), 201);
    expect(omitted.payload.base_sha).toBe(master);
    for (const override of [oldMaster, base]) {
      const stale = await http.post('/api/brain' + taskPath()).set('X-Internal-Token', token)
        .send(body({ payload: { ...payload, base_sha: override } }));
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);
      expect(stale.body.reason_code).toBe('toonflow_bootstrap_master_stale');
    }
    const accepted = await update({ result: { ship_candidate: candidate } });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const { rows: [saved] } = await pool.query('SELECT result FROM tasks WHERE id=$1', [task.id]);
    expect(saved.result.ship_candidate).toEqual(candidate);
    if (scope === configScope || scope === configV2Scope) {
      await verifyBootstrapTerminal({taskId:task.id, update, candidate, pull, diff, urls, master, pool,
        withPriorFull: scope === configV2Scope, setMaster:sha=>{liveRef={ref:'refs/heads/master',object:{type:'commit',sha}};}});
    }
    for (const overrides of [
      { map_scope_hint: [scope, node] },
      ...otherProfiles.map(([other]) => ({ map_scope_hint: [scope, other] })),
      { map_scope_hint: [scope, scope] },
      { payload: { ...payload, headed_manual: false } },
      { payload: { ...payload, base_sha: base } },
      { payload: { ...payload, base_ref: 'refs/heads/main' } },
      { repo_hint: 'other/zenithjoy-toonflow' },
    ]) {
      const response = await http.post('/api/brain' + taskPath()).set('X-Internal-Token', token).send(body(overrides));
      expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
    }
    const replayRequest = {
      source: 'api', source_id: `toonflow-bootstrap-replay:${randomUUID()}`,
      title: `Toonflow 配置重放 ${randomUUID()}`,
      requested_task_type: 'dev', declared_change_kind: 'capability_change', mutation_intent: 'write',
      repo_hint: physicalRepo, map_scope_hint: [scope], branch: payload.branch,
      metadata: { headed_manual: true }, task: { project_id: projectId, status: 'queued' },
    };
    const first = await createRoutedTask(pool, replayRequest);
    const fetchedBeforeReplay = fetch.mock.calls.length;
    liveRef = null;
    const replay = await createRoutedTask(pool, replayRequest);
    expect(replay).toMatchObject({
      task_id: first.task_id, routing_receipt_id: first.routing_receipt_id, deduplicated: true,
      decision: { evidence: { base_sha: master, base_ref: 'refs/heads/master' } },
    });
    await expect(createRoutedTask(pool, { ...replayRequest, base_sha: oldMaster })).rejects
      .toMatchObject({ code: 'toonflow_bootstrap_master_stale' });
    expect(fetch.mock.calls).toHaveLength(fetchedBeforeReplay);

    const masterRef = { ref: 'refs/heads/master', object: { type: 'commit', sha: master } };
    for (const invalid of [null, { ...masterRef, ref: 'refs/heads/main' },
      { ...masterRef, object: { ...masterRef.object, type: 'tag' } }]) {
      liveRef = invalid;
      const request = body();
      const response = await http.post('/api/brain' + taskPath()).set('X-Internal-Token', token).send(request);
      expect(response.status, JSON.stringify(response.body)).toBe(503);
      expect(response.body.reason_code).toBe('toonflow_bootstrap_master_unavailable');
      const { rowCount } = await pool.query('SELECT id FROM tasks WHERE title=$1', [request.title]);
      expect(rowCount).toBe(0);
    }
  } finally {
    fetch.mockRestore();
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  }

}
