export function directorGrants({ it, expect, vi, enable, rpc, call, list, replies, invoke, areaId,
  projectId, taskId, area, parent, row, create, enqueue, activeMap }) {
  it('写入需独立开关和明确意图，拒绝未知字段及跨区调用', async () => {
    enable(true);
    const { body } = await rpc(list);
    expect(body.result.tools.filter(t => !t.annotations.readOnlyHint).map(t => t.name).sort())
      .toEqual(['block_task', 'create_project', 'enqueue_codex_task', 'set_task_priority',
        'submit_owner_decision', 'unblock_task']);
    for (const [name, args] of [['create_project', { ...create, area_id: taskId }],
      ['create_project', { ...create, confirm: undefined }], ['create_project', { ...create, url: 'https://example.invalid' }],
      ['enqueue_codex_task', { ...enqueue, project_id: taskId }], ['enqueue_codex_task', { ...enqueue, payload: {} }]]) {
      const r = await rpc(call(name, args));
      expect(r.body.result?.isError || !!r.body.error).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('新建项目后独立回读，同名重放不会再写', async () => {
    enable(true);
    replies(area, [], parent, parent, area, [parent], parent);
    expect(await invoke('create_project', create)).toMatchObject({ created: true, id: projectId });
    expect(await invoke('create_project', create)).toMatchObject({ created: false, id: projectId });
    const writes = fetch.mock.calls.filter(([, opts]) => opts.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe('http://127.0.0.1:5221/api/brain/projects');
    expect(JSON.parse(writes[0][1].body)).toEqual({ area_id: areaId, name: parent.name, status: 'planning', ai_tier: '知情' });
    expect(fetch.mock.calls[3][0]).toMatch(new RegExp('/projects/' + projectId + '$'));
  });
  it('只暴露真实 block/unblock 语义，不把外部 worker 冒充为已启动 Planner', async () => {
    enable(true);
    const toolNames = (await rpc(list)).body.result.tools.map(tool => tool.name);
    expect(toolNames).toContain('block_task');
    expect(toolNames).toContain('unblock_task');
    expect(toolNames).not.toContain('pause_task');
    expect(toolNames).not.toContain('resume_task');

    replies(area, parent, activeMap, row, parent, row);
    expect(await invoke('enqueue_codex_task', enqueue)).toMatchObject({
      id: taskId, status: 'queued', dispatch_requested: true, dispatcher_status: 'waiting',
      run_status: null, run_id: null,
    });
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith(`/tasks/${taskId}/dispatch`))).toBe(false);
  });

  it('block/unblock 核对操作码、校验归属并回读真实状态', async () => {
    enable(true);
    for (const [name, confirm] of [['block_task', 'BLOCK_TASK'], ['unblock_task', 'UNBLOCK_TASK']]) {
      expect((await rpc(call(name, { project_id: projectId, task_id: taskId, confirm: 'WRONG' }))).body.result.isError).toBe(true);
      expect((await rpc(call(name, { project_id: taskId, task_id: taskId, confirm }))).body.result.isError).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
    replies(parent, row, { success: true }, parent, { ...row, status: 'blocked' });
    expect(await invoke('block_task', { project_id: projectId, task_id: taskId, confirm: 'BLOCK_TASK' }))
      .toMatchObject({ status: 'blocked' });
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ reason: 'project_director' });
  });

  it('只解除 Director 设置的阻塞，保留负责人审批和其他阻塞', async () => {
    enable(true);
    const args = { project_id: projectId, task_id: taskId, confirm: 'UNBLOCK_TASK' };
    const blocked = { ...row, status: 'blocked' };
    replies(parent, { ...row, status: 'in_progress' });
    expect((await rpc(call('block_task', { ...args, confirm: 'BLOCK_TASK' }))).body.result.isError).toBe(true);
    for (const blocked_reason of ['owner_decision', 'unknown', null]) {
      replies(parent, { ...blocked, blocked_reason });
      expect((await rpc(call('unblock_task', args))).body.result.isError).toBe(true);
    }
    expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
    replies(parent, { ...blocked, blocked_reason: 'project_director' }, { success: true }, parent, row);
    expect(await invoke('unblock_task', args)).toMatchObject({ status: 'queued' });
  });

  it('优先级调优核对操作码、拒绝越界并通过正式 PATCH 回读', async () => {
    enable(true);
    const args = { project_id: projectId, task_id: taskId, priority: 'P0', confirm: 'SET_TASK_PRIORITY' };
    expect((await rpc(call('set_task_priority', { ...args, confirm: 'WRONG' }))).body.result.isError).toBe(true);
    expect((await rpc(call('set_task_priority', { ...args, project_id: areaId }))).body.result.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    replies(parent, row, { id: taskId, priority: 'P0' }, parent, { ...row, priority: 'P0' });
    expect(await invoke('set_task_priority', args)).toEqual({ id: taskId, project_id: projectId, priority: 'P0' });
    const write = fetch.mock.calls.find(([, options]) => options.method === 'PATCH');
    expect(write[0]).toBe(`http://127.0.0.1:5221/api/brain/tasks/tasks/${taskId}`);
    expect(JSON.parse(write[1].body)).toEqual({ priority: 'P0' });
  });

  it('提交待决策经任务阻塞正式协议创建可审批 owner_decision，不直写 pending-actions', async () => {
    enable(true);
    const actionId = '4aa5d111-4784-45ea-a60d-462887fc5fd3';
    const deadline = '2027-01-02T03:04:05.000Z';
    const args = { project_id: projectId, task_id: taskId, question: '选择发布窗口',
      options: ['A: 今晚', 'B: 明早'], default: 'B', deadline, reversible: true,
      confirm: 'SUBMIT_OWNER_DECISION' };
    const action = { id: actionId, action_type: 'owner_decision', status: 'pending_approval',
      source: 'owner_decision_guard', signature: `owner-decision:${taskId}`,
      params: { task_id: taskId, default: 'B', reversible: true },
      context: { task_id: taskId, question: args.question, deadline } };
    const blocked = { ...row, status: 'blocked', blocked_reason: 'owner_decision', blocked_detail: {
      question: args.question, options: args.options, default: args.default, deadline,
      reversible: true, waiting_on: 'human',
    } };
    replies(parent, row, { success: true }, parent, blocked, { success: true, actions: [action] },
      parent, blocked, { success: true, actions: [action] });
    expect(await invoke('submit_owner_decision', args)).toEqual({ action_id: actionId, project_id: projectId,
      task_id: taskId, status: 'pending_approval', created: true });
    expect(await invoke('submit_owner_decision', args)).toEqual({ action_id: actionId, project_id: projectId,
      task_id: taskId, status: 'pending_approval', created: false });
    const writes = fetch.mock.calls.filter(([, options]) => options.method === 'POST');
    expect(writes).toHaveLength(1);
    const write = writes[0];
    expect(write[0]).toBe(`http://127.0.0.1:5221/api/brain/tasks/${taskId}/block`);
    expect(JSON.parse(write[1].body)).toEqual({ reason: 'owner_decision', detail: {
      question: args.question, options: args.options, default: args.default, deadline,
      reversible: true, waiting_on: 'human',
    } });
  });

  it('仅在授权项目实际取得合并与现役版本后留下可比对的投递编号', async () => {
    const director_sha = 'b'.repeat(40);
    enable(false, director_sha);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const ref = { project_id: projectId, task_id: taskId };
    const candidate = { schema_version: 1, stage: 'candidate', task_id: taskId,
      actor: 'owner', repo: 'perfectuser21/cecelia', pr_number: 7424, pr_state: 'OPEN',
      pr_url: 'https://github.com/perfectuser21/cecelia/pull/7424', merged: false,
      head_sha: 'a'.repeat(40), facts: ['不要记录原文'] };
    replies({ ...parent, area_id: taskId }, parent, row, parent, { ...row, result: { ship_candidate: candidate } });
    await rpc(call('get_task_result', ref), null).expect(401);
    expect((await rpc(call('get_task_result', ref))).body.result.isError).toBe(true);
    expect((await invoke('get_task_result', ref)).receipt_id).toBeUndefined();
    expect((await invoke('get_task_result', ref)).receipt_id).toBeUndefined();
    const merge = { head_sha: candidate.head_sha, pr_number: candidate.pr_number, merge_sha: director_sha };
    replies(parent, { ...row, director_merge: merge, result: { ship_candidate: candidate } });
    const answer = await invoke('get_task_result', ref);
    expect(answer.delivery).toEqual({ ...merge, director_sha });
    const events = output.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('director.delivery '));
    expect(events).toHaveLength(1);
    expect(answer.receipt_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.parse(events[0].slice('director.delivery '.length))).toEqual({
      ...ref, ...merge, director_sha, receipt_id: answer.receipt_id,
      delivered_at: expect.any(String),
    });
  });

  it('已授权的可逆管理操作按范围执行，派工和审批保留约束', async () => {
    enable(true);
    const tools = (await rpc(list)).body.result.tools;
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    for (const name of ['block_task', 'unblock_task', 'set_task_priority', 'create_project']) {
      const tool = byName[name];
      expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      expect(tool.inputSchema.required).toContain('confirm');
      expect(tool.description).not.toContain('逐次确认');
      expect(tool.description).toContain('授权');
    }
    expect(byName.enqueue_codex_task.annotations.destructiveHint).toBe(true);
    expect(byName.enqueue_codex_task.description).toContain('明确授权派工');
    expect(byName.submit_owner_decision.description).toContain('审批');
  });

  it('授权自动化读取只为匹配的已合并候选记录实际投递，不替原工作区签收', async () => {
    const director_sha = 'b'.repeat(40);
    enable(false, director_sha);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const candidate = { schema_version: 1, stage: 'candidate', task_id: taskId, actor: 'owner',
      repo: 'perfectuser21/cecelia', pr_number: 7424, pr_state: 'OPEN', merged: false,
      pr_url: 'https://github.com/perfectuser21/cecelia/pull/7424', head_sha: 'a'.repeat(40) };
    const merge = { head_sha: candidate.head_sha, pr_number: candidate.pr_number, merge_sha: director_sha };
    const merged = { ...row, director_merge: { ...merge, automation_allowed: true }, result: { ship_candidate: candidate } };
    const automation = { ...merge, director_sha };
    const ref = { project_id: projectId, task_id: taskId };
    const read = override => call('get_task_result', { ...ref, automation: { ...automation, ...override } });
    await rpc(read(), null).expect(401);
    expect((await rpc(read({ read: true }))).body.result.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    for (const [task, code] of [
      [{ ...merged, director_merge: merge }, 'AUTOMATION_NOT_AUTHORIZED'],
      [{ ...merged, payload: { director_read_policy: 'original_workspace' } }, 'AUTOMATION_POLICY_RESTRICTED'],
      [{ ...merged, payload: { director_request: true } }, 'AUTOMATION_POLICY_RESTRICTED'],
    ]) {
      replies(parent, task);
      const result = (await rpc(read())).body.result;
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).code).toBe(code);
    }
    replies(parent, merged);
    const wrongCandidate = (await rpc(read({ pr_number: 7423 }))).body.result;
    expect(JSON.parse(wrongCandidate.content[0].text).code).toBe('CANDIDATE_MISMATCH');
    replies(parent, merged);
    const wrongVersion = (await rpc(read({ director_sha: candidate.head_sha }))).body.result;
    expect(JSON.parse(wrongVersion.content[0].text).code).toBe('DIRECTOR_VERSION_MISMATCH');
    expect(output.mock.calls.filter(([line]) => String(line).startsWith('director.delivery '))).toHaveLength(0);
    replies(parent, merged);
    const ordinary = await invoke('get_task_result', ref);
    expect(ordinary.result.merge).toEqual(merge);
    for (const task of [{ ...merged, director_merge: merge },
      { ...merged, director_merge: merge, payload: { automation_allowed: true } },
      { ...merged, payload: { director_request: true } },
      { ...merged, payload: { director_read_policy: 'original_workspace' } },
      { ...merged, payload: { director_read_policy: 'unknown' } },
      { ...merged, director_merge: null }, { ...merged, project_id: taskId }]) {
      replies(parent, task);
      expect((await rpc(read())).body.result.isError).toBe(true);
    }
    for (const patch of [{ pr_number: 7423 }, { head_sha: director_sha },
      { merge_sha: candidate.head_sha }, { director_sha: candidate.head_sha }]) {
      replies(parent, merged);
      expect((await rpc(read(patch))).body.result.isError).toBe(true);
    }
    replies(parent, merged);
    const answer = await invoke('get_task_result', { ...ref, automation });
    expect(answer.delivery).toEqual({ ...automation, mode: 'authorized_automation' });
    expect(answer.receipt_id).toMatch(/^[a-f0-9-]{36}$/);

    replies(parent, merged);
    const { readDirectorResult } = await import('./director-readback.mjs');
    const receipt = await readDirectorResult([
      '--mode', 'authorized_automation', '--project-id', projectId, '--task-id', taskId,
      '--pr-number', String(merge.pr_number), '--head-sha', merge.head_sha, '--merge-sha', merge.merge_sha,
      '--director-sha', director_sha,
    ], { DIRECTOR_MCP_URL: 'https://director.example.invalid/mcp', DIRECTOR_ACCESS_SESSION: 'test-session' },
    async (_, options) => Response.json((await rpc(JSON.parse(options.body)).expect(200)).body));
    expect(receipt).toEqual({ ...ref, ...answer.delivery, receipt_id: expect.any(String) });
    expect(receipt.receipt_id).not.toBe(answer.receipt_id);
    const events = output.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('director.delivery '));
    expect(events.map(line => JSON.parse(line.slice('director.delivery '.length)))).toEqual([
      { ...ref, ...ordinary.delivery, receipt_id: ordinary.receipt_id, delivered_at: expect.any(String) },
      { ...ref, ...answer.delivery, receipt_id: answer.receipt_id, delivered_at: expect.any(String) },
      { ...receipt, delivered_at: expect.any(String) },
    ]);
  });
}
