import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { createRoutedTask } from '../../work-routing-store.js';
import { assertToonflowOrdinaryPaths } from '../../lib/managed-github-candidate.js';
import { assertDispatchRoutingReceipt } from '../../lib/dispatch-receipt-authority.js';

export async function verifyToonflowOrdinaryRouting({ pool, projectId, physicalRepo, registry }) {
  const scope = 'toonflow_managed_coding';
  const master = 'f8833f683c00d435ccba748be157187fcd2d1233';
  const branch = 'cp-toonflow-managed-test';
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'toonflow-test-token';
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    expect(String(url)).toBe(`https://api.github.com/repos/${physicalRepo}/git/ref/heads/master`);
    expect(options.redirect).toBe('error');
    return Response.json({ ref: 'refs/heads/master', object: { type: 'commit', sha: master } });
  });
  const request = {
    source: 'api', source_id: randomUUID(), title: 'Toonflow 受管派单 ' + randomUUID(),
    requested_task_type: 'codex_dev', declared_change_kind: 'bugfix', mutation_intent: 'write',
    repo_hint: physicalRepo, map_scope_hint: [scope], branch, task: { project_id: projectId, status: 'queued' },
  };
  try {
    const created = await createRoutedTask(pool, request);
    const { rows: [task] } = await pool.query('SELECT * FROM tasks WHERE id=$1', [created.task_id]);
    const { rows: [receipt] } = await pool.query('SELECT * FROM work_routing_receipts WHERE id=$1', [created.routing_receipt_id]);
    const binding = { base_sha: master, base_ref: 'refs/heads/master', branch };
    expect(task).toMatchObject({ task_type: 'codex_dev', payload: { ...binding, repo: registry, base_repo: physicalRepo } });
    expect(receipt).toMatchObject({ pipeline: 'agent_development', repo: registry, evidence: binding });
    expect(receipt.evidence.canvas_source_slice).toBeUndefined();
    expect(assertDispatchRoutingReceipt(task, receipt)).toBe(true);
    expect(() => assertDispatchRoutingReceipt({ ...task, payload: { ...task.payload, base_sha: 'c'.repeat(40) } }, receipt))
      .toThrow('route_violation');

    const conversation = { ...request, source: 'conversation', source_id: randomUUID(), title: '文件范围读回 ' + randomUUID() };
    const snapshot = { manifestVersionId: randomUUID(), projectionRunId: randomUUID(),
      owners: [{ path: 'src/video.ts', nodeKey: 'batch_mashup' }] };
    const withScope = (req, scope) => createRoutedTask(pool, req, null, { toonflowTargetScope: scope });
    const target = await withScope(conversation, snapshot);
    const readTarget = async id => (await pool.query(
      'SELECT evidence FROM work_routing_receipts WHERE task_id=$1', [id])).rows[0].evidence;
    expect((await readTarget(target.task_id)).toonflow_target_scope).toEqual(snapshot);
    expect((await withScope(conversation, snapshot)).task_id).toBe(target.task_id);
    await expect(withScope(conversation, { ...snapshot, projectionRunId: randomUUID() }))
      .rejects.toMatchObject({ code: 'routing_map_scope_unresolved' });
    expect((await readTarget(target.task_id)).toonflow_target_scope).toEqual(snapshot);
    const oldConversation = { ...conversation, source_id: randomUUID(), title: '历史范围读回 ' + randomUUID() };
    const historical = await createRoutedTask(pool, oldConversation);
    expect((await withScope(oldConversation, snapshot)).task_id).toBe(historical.task_id);
    expect((await readTarget(historical.task_id)).toonflow_target_scope).toBeUndefined();
    await expect(withScope(request, snapshot)).rejects.toMatchObject({ code: 'routing_map_scope_unresolved' });

    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockClear().mockRejectedValue(new Error('offline'));
    const replay = await createRoutedTask(pool, request);
    expect(replay).toMatchObject({ deduplicated: true, task_id: task.id, routing_receipt_id: receipt.id });
    await expect(createRoutedTask(pool, { ...request, base_sha: 'c'.repeat(40) }))
      .rejects.toMatchObject({ code: 'toonflow_coding_master_stale' });
    expect(fetch).not.toHaveBeenCalled();
    await expect(createRoutedTask(pool, { ...request, source_id: randomUUID() }))
      .rejects.toMatchObject({ code: 'toonflow_coding_master_unavailable' });
    expect((await pool.query('SELECT id FROM tasks WHERE title=$1', [request.title])).rowCount).toBe(1);
  } finally {
    fetch.mockRestore();
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
}

export async function verifyToonflowOrdinaryPathProtection(physicalRepo) {
  const head = 'c'.repeat(40);
  const master = 'f8833f683c00d435ccba748be157187fcd2d1233';
  const ordinaryPath = 'apps/server/src/lib/middleware.ts';
  const diff = {
    status: 'ahead', base_commit: { sha: master }, merge_base_commit: { sha: master },
    commits: [{ sha: head }], total_commits: 1, ahead_by: 1, behind_by: 0,
    files: [{ filename: ordinaryPath, status: 'modified' }],
  };
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'toonflow-test-token';
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    expect(String(url)).toBe(`https://api.github.com/repos/${physicalRepo}/compare/${master}...${head}?per_page=100`);
    expect(options.redirect).toBe('error');
    return Response.json(diff);
  });
  try {
    await assertToonflowOrdinaryPaths(head, master);
    for (const protectedPath of [
      '.claude/skills/.skills-source.json', '.claude/skills/skillsSource.json',
      'scripts/skillsSource.py', 'scripts/skillsSource.ts', '.github/workflows/toonflow-poteto-qa.yml',
      '.github/workflows/toonflowPotetoQa.yml',
      'apps/server/src/router.ts',
    ]) {
      diff.files = [{ filename: protectedPath, status: 'modified' }];
      await expect(assertToonflowOrdinaryPaths(head, master)).rejects.toMatchObject({ code: 'TOONFLOW_CODING_PROTECTED_PATH' });
      diff.files = [{ filename: ordinaryPath, status: 'renamed', previous_filename: protectedPath }];
      await expect(assertToonflowOrdinaryPaths(head, master)).rejects.toMatchObject({ code: 'TOONFLOW_CODING_PROTECTED_PATH' });
    }
  } finally {
    fetch.mockRestore();
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
}
