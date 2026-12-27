vi.mock('../../lib/task-completion-pr.js',()=>({verifyTaskCompletionPr:async task=>{if(task.pr_url&&!task.pr_merged_at)throw Object.assign(Error('PR_NOT_MERGED'),{code:'PR_NOT_MERGED',pr_url:task.pr_url});return task.verifiedPr ?? null;}}));
import { describe, expect, it, vi } from 'vitest';
import { registerTaskPatchRoute } from '../task-task-patch.js';

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function captureHandler(pool) {
  pool.connect??=async()=>({query:async(sql,params)=>{
    if(/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)/.test(sql)||sql.includes('FOR UPDATE'))return {rows:[]};
    if(sql==="SELECT pg_advisory_xact_lock_shared(hashtextextended('headed_task_owner:'||$1::text,0))")return {rows:[{}]};
    if(sql.includes('AS native_owned'))return {rows:[{native_owned:false}]};
    if(sql==="SELECT payload->'headed_takeover' AS headed_takeover FROM tasks WHERE id=$1")return {rows:[]};
    return pool.query(sql,params);
  },release:()=>{}});
  let handler;
  const router = {
    patch: vi.fn((path, ...handlers) => {
      expect(path).toBe('/:id');
      handler = handlers.at(-1);
    }),
  };
  registerTaskPatchRoute(router, {
    pool,
    terminalStatuses: ['completed', 'failed', 'cancelled'],
  });
  return handler;
}

describe('registerTaskPatchRoute', () => {
  it('拒绝通过通用任务字段写入受管续跑记录', async () => {
    const pool = { query: vi.fn() };
    const response = createResponse();
    await captureHandler(pool)({
      params: { id: 'task-1' }, body: { result: { managed_ci_recovery: null } }, headers: {},
    }, response);
    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('MANAGED_CI_RECOVERY_RESULT_RESERVED');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it.each([{ verdict: 'PASS' }, null])('普通写入口拒绝自填或擦除独立证据 %j', async independent_e2e => {
    const pool = { query: vi.fn() };
    const response = createResponse();
    await captureHandler(pool)({
      params: { id: 'task-1' }, body: { result: { independent_e2e } }, headers: {},
    }, response);
    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('CODING_INDEPENDENT_EVIDENCE_RESERVED');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it.each([null, { verdict: 'PASS', qa_actor: 'another-agent' }])('普通任务更新不能写入无改动验收回执 %j', async coding_no_change_verification => {
    const pool = { query: vi.fn() };
    const response = createResponse();
    await captureHandler(pool)({
      params: { id: 'task-1' }, body: { result: { coding_no_change_verification } }, headers: {},
    }, response);
    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('CODING_NO_CHANGE_EVIDENCE_RESERVED');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('拒绝通过通用任务字段写入独立验收执行失败回执', async () => {
    const pool = { query: vi.fn() };
    const response = createResponse();
    await captureHandler(pool)({
      params: { id: 'task-1' }, body: { result: { coding_pathway_qa_failure: {} } }, headers: {},
    }, response);
    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('CODING_QA_FAILURE_RESULT_RESERVED');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('拒绝通过通用任务字段写入或清空权威合并请求', async () => {
    const pool = { query: vi.fn() };
    const handler = captureHandler(pool);
    for (const request of [null, { run_id: 'fixture', head: 'a'.repeat(40) }]) {
      const response = createResponse();
      await handler({ params: { id: 'task-1' },
        body: { result: { coding_pathway_shipping_request: request } }, headers: {} }, response);
      expect(response.statusCode).toBe(409);
      expect(response.body.code).toBe('CODING_SHIPPING_REQUEST_RESULT_RESERVED');
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('未完成硬依赖时拒绝 blocked → queued', async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{
          status: 'blocked',
          task_type: 'dev',
          orchestrator: null,
          has_pending_hard_dependencies: true,
        }],
      }),
    };
    const handler = captureHandler(pool);
    const response = createResponse();

    await handler({
      params: { id: 'source-task-1' },
      body: { status: 'queued' },
      headers: {},
    }, response);

    expect(response.statusCode).toBe(409);
    expect(response.body).toMatchObject({ error: 'harness_gap_dependencies_unresolved' });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('空 PATCH 请求返回 400 且不写 tasks', async () => {
    const pool = { query: vi.fn() };
    const handler = captureHandler(pool);
    const response = createResponse();

    await handler({ params: { id: 'task-1' }, body: {}, headers: {} }, response);

    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ error: 'No fields to update' });
    expect(pool.query).not.toHaveBeenCalled();
  });
});


describe('dev字段更新入口的完成门', () => {
  const selection = {
    playbook: 'bug-fix', source_revision: 'a'.repeat(40), intent: '修复回归',
    acceptance: ['原用例通过'], actor: 'headed:developer'
  };
  const verification = {
    task_id: 'coding-task', playbook: selection.playbook,
    source_revision: selection.source_revision, verdict: 'pass',
    evidence: [{ criterion: '原用例通过', ref: 'https://github.com/example/project/actions/runs/1', sha256: 'b'.repeat(64) }]
  };

  it('结单时在同一写入中保留服务核验的原合并 SHA 与实际部署 SHA', async () => {
    const seal = { head: 'a'.repeat(40), deployment: { merge_sha: 'b'.repeat(40), release_sha: 'c'.repeat(40) } };
    const task = { id: 'coding-task', status: 'in_progress', task_type: 'dev',
      result: { coding_pathway_selection: selection, coding_pathway_verification: verification },
      verifiedPr: { stageResult: { qa_stage_seal: seal } } };
    const pool = { query: vi.fn().mockResolvedValue({ rows: [task] }) };
    const response = createResponse();
    await captureHandler(pool)({ params: { id: task.id }, body: { status: 'completed' }, headers: {} }, response);
    expect(response.statusCode).toBe(200);
    const [sql, params] = pool.query.mock.calls.find(([query]) => query.startsWith('UPDATE tasks'));
    expect(sql).toContain('result =');
    expect(params).toContain(JSON.stringify({ qa_stage_seal: seal }));
  });

  it('拒绝通用字段重写受保护的部署核验', async () => {
    const pool = { query: vi.fn() };
    const response = createResponse();
    await captureHandler(pool)({ params: { id: 'coding-task' },
      body: { result: { qa_stage_seal: null } }, headers: {} }, response);
    expect(response.statusCode).toBe(409);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it.each([
    [{}, 'CODING_PATHWAY_SELECTION_REQUIRED'],
    [{ coding_pathway_selection: selection }, 'CODING_PATHWAY_VERIFICATION_REQUIRED'],
    [{ coding_pathway_selection: selection,
       coding_pathway_verification: { ...verification, task_id: 'another-task' } },
    'CODING_PATHWAY_VERIFICATION_REQUIRED'],
    [{ coding_pathway_selection: selection, coding_pathway_verification: verification }, null]
  ])('只接受已保存且绑定原单的验收凭证，预期 %j %s', async (result, expectedCode) => {
    const pool = { query: vi.fn().mockResolvedValue({
      rows: [{ id: 'coding-task', status: 'in_progress', task_type: 'dev', result }]
    }) };
    const response = createResponse();
    await captureHandler(pool)({
      params: { id: 'coding-task' },
      body: { status: 'completed', result: { coding_pathway_verification: verification } },
      headers: {},
    }, response);
    expect(response.statusCode).toBe(expectedCode ? 422 : 200);
    if (expectedCode) expect(response.body.code).toBe(expectedCode);
  });

  it.each(['dev', 'codex_dev'])('缺少 Poteto PLAY 记录的 %s 任务不能完成', async task_type => {
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{ id: 'coding-task', status: 'in_progress', task_type, result: {} }],
      }),
    };
    const response = createResponse();
    await captureHandler(pool)({
      params: { id: 'coding-task' },
      body: { status: 'completed' },
      headers: {},
    }, response);
    expect(response.statusCode).toBe(422);
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{review_required_raw:'true',review_status:'rejected'},'REVIEW_NOT_APPROVED'],
    [{review_required_raw:'true',review_status:'pending'},'REVIEW_NOT_APPROVED'],
    [{review_required_raw:'true',review_status:'approved',pr_url:'https://github.com/owned/repo/pull/1',pr_merged_at:null},'PR_NOT_MERGED'],
  ])('未满足%s时不写终态', async (fields, code) => {
    const pool={query:vi.fn().mockResolvedValue({rows:[{id:'owned-task',status:'in_progress',task_type:'dev',...fields}]})};
    const handler=captureHandler(pool),res=createResponse();
    await handler({params:{id:'owned-task'},body:{status:'completed'},headers:{}},res);
    expect(res.statusCode).toBe(422); expect(res.body.code).toBe(code); expect(pool.query).toHaveBeenCalledTimes(1);
  });
});


describe('通用Gap依赖仍阻止未验真任务接棒',()=>{
  it.each(['queued','in_progress','completed'])('未解决Gap拒绝blocked→%s',async status=>{
    const pool={query:vi.fn().mockResolvedValue({rows:[{status:'blocked',task_type:'dev',claimed_by:'owner',has_unresolved_harness_gaps:true,has_pending_hard_dependencies:false}]})};
    const res=createResponse();await captureHandler(pool)({params:{id:'owned-gap'},body:{status},headers:{}},res);
    expect(res.statusCode).toBe(409);expect(pool.query).toHaveBeenCalledTimes(1);
  });
});
