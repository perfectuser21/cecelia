import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { applyApprovedFileAction } from './file-actions.mjs';
import { consumeFleetSchedule, runFleetTask } from './run.mjs';

const ID = '09aab3a0-9d31-48a8-9cd1-513bf75613b3';
const digest = content => createHash('sha256').update(content).digest('hex');

const fixtureDirs = [];
afterEach(async () => {
  for (const dir of fixtureDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fleet-maintenance-test-')));
  fixtureDirs.push(dir);
  const sourceRoot = join(dir, 'source');
  const archiveRoot = join(dir, 'archive');
  await mkdir(sourceRoot, { mode: 0o700 });
  await mkdir(archiveRoot, { mode: 0o700 });
  return { sourceRoot, archiveRoot, file: 'build.tar', sha256: digest('fixture') };
}

test('归档读回血缘摘要后删除源，重试复用原副本', async () => {
  const approval = await fixture();
  const source = join(approval.sourceRoot, approval.file);
  await writeFile(source, 'fixture');
  const archive = () => applyApprovedFileAction({ ...approval, kind: 'archive' });
  assert.equal((await archive()).status, 'applied');
  await assert.rejects(readFile(source), { code: 'ENOENT' });
  assert.equal(await readFile(join(approval.archiveRoot, approval.file), 'utf8'), 'fixture');
  assert.deepEqual(await archive(), {
    kind: 'archive', status: 'already_archived', sha256: approval.sha256, removedBytes: 0,
  });
});

test('摘要不符、软链接和不同内容的旧归档都被拒绝', async () => {
  const approval = await fixture();
  const source = join(approval.sourceRoot, approval.file);
  await writeFile(source, 'touched');
  await assert.rejects(applyApprovedFileAction({ ...approval, kind: 'cleanup' }), /摘要/);
  await writeFile(source, 'fixture');
  await writeFile(join(approval.archiveRoot, approval.file), 'older');
  await assert.rejects(applyApprovedFileAction({ ...approval, kind: 'archive' }), /已有内容/);
  const link = 'link.tar';
  await symlink(source, join(approval.sourceRoot, link));
  await assert.rejects(applyApprovedFileAction({ ...approval, kind: 'cleanup', file: link }), /普通文件/);
  assert.equal(await readFile(source, 'utf8'), 'fixture');
});

test('完成的 Brain 原单只读回回执，不重复采样、调用 Agent 或执行动作', async () => {
  const receipt = { status: 'all_hosts_read', appliedActions: [{ actionId: 'build', status: 'applied' }] };
  const result = await runFleetTask({
    taskId: ID,
    fetchImpl: async (_url, input) => {
      assert.equal(input.method, 'GET');
      return Response.json({ id: ID, status: 'completed', payload: { fleet_maintenance: true }, result: { fleet_maintenance: receipt } });
    },
    probe: () => assert.fail('不应再次启动探针'),
    assess: () => assert.fail('不应再次启动 Agent'),
  });
  assert.deepEqual(result, receipt);
});

test('定时任务停用时只读模板，不领单', async () => {
  const result = await consumeFleetSchedule({
    scheduleId: ID,
    fetchImpl: async url => {
      assert.equal(url.pathname, '/api/brain/recurring-tasks');
      return Response.json([{ id: ID, is_active: false, template: { payload: { fleet_maintenance: true } } }]);
    },
  });
  assert.deepEqual(result, { status: 'schedule_inactive' });
});
