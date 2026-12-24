import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { load } from 'js-yaml';

const run = promisify(execFile);
const sha = 'a'.repeat(40);
const workflow = load(await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));

test('主线 Brain 发布结算后必须请求同版本 Director，拒绝旧版本回执', async t => {
  const root = await mkdtemp(join(tmpdir(), 'director-ci-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'scripts/ci'), { recursive: true });
  await symlink(import.meta.dirname, join(root, 'scripts/deploy'));
  await writeFile(join(root, 'scripts/ci/run-brain-deploy.sh'), 'echo brain > settled\n');
  const events = [];
  let actual = sha;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    events.push([await readFile(join(root, 'settled'), 'utf8'), req.method, req.url, JSON.parse(body)]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'verified', target_sha: sha, director_sha: actual }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { PATH: process.env.PATH, GITHUB_SHA: sha, RUNNER_TEMP: root,
    DEPLOY_TOKEN: 'fixture', BRAIN_URL: 'http://127.0.0.1:' + server.address().port };
  async function deploy() {
    for (const step of workflow.jobs['brain-deploy'].steps) {
      if (step.run) await run('bash', ['-eo', 'pipefail', '-c', step.run], { cwd: root, env });
    }
  }
  await deploy();
  assert.deepEqual(events, [['brain\n', 'POST', '/api/brain/deploy', { mode: 'director', sha }]]);
  actual = 'b'.repeat(40);
  await assert.rejects(deploy());
});
