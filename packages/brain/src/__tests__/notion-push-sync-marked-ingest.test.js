import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
const mockNotionReq = vi.fn();
const mockCreateRoutedTask = vi.fn();
vi.mock('../db.js', () => ({ default: { query: mockQuery } }));
vi.mock('../recurring-notion-sync.js', () => ({ notionReq: mockNotionReq, getToken: () => 'tok' }));
vi.mock('../work-routing-store.js', () => ({ createRoutedTask: mockCreateRoutedTask }));

const ZH32 = '11111111222233334444555555555555';
const enPage = (desc) => ({
  id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', last_edited_time: '2026-09-23T00:12:00.000Z',
  properties: {
    Name: { title: [{ plain_text: '[P1] 用 Claude Code 把首页按钮改蓝' }] },
    Description: { rich_text: [{ plain_text: desc }] },
    Status: { status: { name: 'Delegated' } },
    'Plan Date': { date: { start: '2026-09-24T09:00:00.000+08:00' } },
  },
});
const zhPage = {
  id: '11111111-2222-3333-4444-555555555555', created_time: '2026-09-23T00:10:00.000Z',
  properties: {
    '名称': { title: [{ plain_text: '用 Claude Code 把首页按钮改蓝' }] },
    '备注': { rich_text: [{ plain_text: 'opc_department=dev' }] },
    '状态': { status: { name: '委派' } },
    'OpenClaw任务号': { rich_text: [{ plain_text: 'en:aaaaaaaabbbbccccddddeeeeeeeeeeee' }] },
    '优先级': { select: { name: '高' } },
    '预期完成日期': { date: { start: '2026-09-24T09:00:00.000+08:00' } },
    '执行通道': { select: null },
    '执行 Agent / Workflow': { relation: [{ id: 'wf-1' }] }, '使用 Skill': { relation: [] }, 'AI 业务任务': { relation: [] },
    '负责人': { people: [{ id: 'u-1' }] }, '归档': { checkbox: false },
  },
};

describe('ingestDelegatedPage：[zh:] 标记行 → qiumi_task', () => {
  beforeEach(() => { mockQuery.mockReset(); mockNotionReq.mockReset(); mockCreateRoutedTask.mockReset(); });

  it('createRoutedTask 参数：qiumi_task/none/operations/manual/external-worker/queued，payload 带页id与完整原始信息，不写 notion_id', async () => {
    mockNotionReq
      .mockResolvedValueOnce({ results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: '正文' }] } }], has_more: false }) // en 正文
      .mockResolvedValueOnce(zhPage)   // GET zh page
      .mockResolvedValueOnce({ results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: '中文正文' }] } }], has_more: false }) // zh 正文
      .mockResolvedValue({});          // PATCH zh / PATCH en
    mockCreateRoutedTask.mockResolvedValue({ task: { id: '15f42776-8d1b-430d-b27a-38a480b93151' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const r = await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(`[zh:${ZH32}] opc_department=dev`), {
      env: { NOTION_TENANT_MAP: JSON.stringify({ 'c69c40c2-ba63-8271-badf-01c5410d8929': 'yueshengyun' }) },
    });
    expect(r).toEqual({ taskId: '15f42776-8d1b-430d-b27a-38a480b93151', kind: 'qiumi_task' });
    const req = mockCreateRoutedTask.mock.calls[0][1];
    expect(req).toMatchObject({
      source: 'inbox', source_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      requested_task_type: 'qiumi_task', mutation_intent: 'none', declared_domain: 'operations',
      task: { priority: 'P1', status: 'queued', trigger_source: 'manual', executor_kind: 'external-worker' },
    });
    expect(req.metadata).toMatchObject({
      source: 'notion_gtd', origin: 'zh',
      notion_page_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      notion_zh_page_id: '11111111-2222-3333-4444-555555555555',
      dedup_by_notion_page: 'true', // 458 去重豁免键（字符串 'true'，INSERT 即带）
      tenant_id: 'yueshengyun', headed_manual: true,
      qiumi_source: {
        title: '用 Claude Code 把首页按钮改蓝', remark: 'opc_department=dev', body: '中文正文',
        priority_raw: '高', due_at: '2026-09-24T09:00:00.000+08:00', channel: null,
        agent_workflow_ids: ['wf-1'], skill_ids: [], business_task_ids: [], owner_ids: ['u-1'],
      },
    });
    expect(req).not.toHaveProperty('repo_hint');
    expect(req).not.toHaveProperty('declared_change_kind');
    // 只有旧列「预期完成日期」（决策 51c09285 起 = 开始时间）、没填「预期结束时间」→ 不写 due_at：
    // due_at 是截止（手机忙排队的等待上限读它），拿开始时间当截止会让任务一忙就判过期。绝不 UPDATE notion_id
    const sqls = mockQuery.mock.calls.map((c) => c[0]);
    expect(sqls.some((s) => /UPDATE tasks SET due_at/.test(s)), '开始时间被当成截止写进 due_at').toBe(false);
    expect(sqls.some((s) => /notion_id\s*=/.test(s))).toBe(false);
    // tenant_id 必须落列，不能只躺在 payload：458 建了列，routes/看板按列过滤，恒 NULL = 租户隔离形同虚设
    const tenantCall = mockQuery.mock.calls.find((c) => /UPDATE tasks SET tenant_id/.test(c[0]));
    expect(tenantCall).toBeDefined();
    expect(tenantCall[1]).toEqual(['15f42776-8d1b-430d-b27a-38a480b93151', 'yueshengyun']);
    // 中文页：任务号 brain:<id> + 状态排队中（任务此刻是 queued）；英文页：Description 追加 brain:
    const zhPatch = mockNotionReq.mock.calls.find((c) => c[1] === '/pages/11111111-2222-3333-4444-555555555555' && c[2] === 'PATCH')[3];
    expect(zhPatch.properties['OpenClaw任务号'].rich_text[0].text.content).toBe('brain:15f42776-8d1b-430d-b27a-38a480b93151');
    expect(zhPatch.properties['状态'].status.name).toBe('排队中');
    const enPatch = mockNotionReq.mock.calls.find((c) => c[1] === '/pages/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' && c[2] === 'PATCH')[3];
    expect(enPatch.properties.Description.rich_text[0].text.content).toMatch(/brain:15f42776-8d1b-430d-b27a-38a480b93151 ✓已接管$/);
  });

  it('中文选择的设备及账号进入 Brain，并绑定西安 M4；错账号与设备正文冲突被阻断', async () => {
    const devicePageId = '3dbc40c2-ba63-817c-8239-f5a4cba3c0ac';
    const targetPage = { id: devicePageId, parent: { database_id: '3d4c40c2-ba63-816d-b72d-d520f2cd090a' },
      properties: { 序列号: { rich_text: [{ plain_text: 'ANGYVB4311010223' }] } } };
    const selectedPage = { ...zhPage, properties: { ...zhPage.properties, '执行 Agent / Workflow': { relation: [] },
      设备: { relation: [{ id: devicePageId }] }, 使用账号: { rich_text: [{ plain_text: '抖音：90915521618' }] } } };
    mockNotionReq.mockImplementation(async (_, path, method) => {
      if (method === 'GET' && path === `/pages/${zhPage.id}`) return selectedPage;
      if (method === 'GET' && path === `/pages/${devicePageId}`) return targetPage;
      if (method === 'GET') return { results: [], has_more: false };
      return {};
    });
    mockCreateRoutedTask.mockResolvedValue({ task: { id: '15f42776-8d1b-430d-b27a-38a480b93151' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(`[zh:${ZH32}] 只读核对`), { env: {} });
    const payload = mockCreateRoutedTask.mock.calls[0][1].metadata;
    expect(payload.notion_phone_selection).toMatchObject({ device_page_id: devicePageId,
      serial: 'ANGYVB4311010223', account: '抖音：90915521618' });
    const phones = [{ serial: 'ANGYVB4311010223', nickname: '小彩', host: 'xian-m4', profile: 'xiaolongxia',
      douyin_accounts: [{ id: '90915521618', nickname: 'Ai办公室', current: true }] },
      { serial: 'OTHER-PHONE', nickname: '小黄', host: 'xian-m4',
        douyin_accounts: [{ id: '44997267357', current: true }] }];
    const pool = { query: async (sql) => ({ rows: sql.includes('FROM phone_registry') ? phones : [] }) };
    const { routeNativeQiumiTask } = await import('../routing/native-qiumi-route.js');
    const route = () => routeNativeQiumiTask({ id: 'test-task', title: '只读核对', payload }, { pool });
    const good = await route();
    expect(good.payloadPatch?.qiumi_route.device_hint).toMatchObject({ serial: 'ANGYVB4311010223',
      host: 'xian-m4', account: { id: '90915521618' } });
    const { nativeAgentStartRequest } = await import('../lib/native-agent-protocol.js');
    const request = nativeAgentStartRequest({
      id: 'test-task', tenant_id: 'test-tenant', payload: { ...payload, ...good.payloadPatch },
    }, Date.now(), {});
    expect(request.prompt).toContain('"device":{"is_device":true,"serial":"ANGYVB4311010223","host":"xian-m4"');
    expect(request.prompt).toContain('"id":"90915521618"');
    payload.notion_phone_selection.account = '44997267357';
    const wrongAccount = await route();
    expect(wrongAccount).toMatchObject({ outcome: 'blocked', reason: 'notion_phone_account_mismatch' });
    const { persistDecision } = await import('../routing/qiumi-router.js');
    await persistDecision({ query: mockQuery }, { id: 'test-task' }, wrongAccount);
    expect(mockQuery.mock.lastCall[1]).toEqual(['test-task', 'notion_phone_account_mismatch', wrongAccount.note]);
    payload.notion_phone_selection.account = 'Ai办公室';
    expect((await route()).payloadPatch?.device_serial).toBe('ANGYVB4311010223');
    payload.notion_phone_selection.serial = 'missing-from-registry';
    expect(await route()).toMatchObject({ outcome: 'blocked', reason: 'notion_phone_unavailable' });
    payload.notion_phone_selection.serial = 'ANGYVB4311010223';
    payload.qiumi_source.body = '【执行参数】\n设备：小黄\n【执行参数结束】';
    payload.native_agent_content.empty_body = false;
    expect(await route()).toMatchObject({ outcome: 'blocked', reason: 'notion_phone_device_conflict' });
    delete payload.notion_phone_selection;
    payload.qiumi_source.body = '【执行参数】\n设备：小彩\n【执行参数结束】\n抖音账号：44997267357';
    expect(await route()).toMatchObject({ outcome: 'unresolved', reason: 'device_unresolved' });
  });

  it('QIUMI_DISPATCH_ENABLED 未开 → 入账写 headed_manual=true（第一道闸，任务落地即不被 tick 抢跑）', async () => {
    mockNotionReq
      .mockResolvedValueOnce({ results: [], has_more: false })
      .mockResolvedValueOnce(zhPage)
      .mockResolvedValueOnce({ results: [], has_more: false })
      .mockResolvedValue({});
    mockCreateRoutedTask.mockResolvedValue({ task: { id: 'c1c1c1c1-1111-2222-3333-444444444444' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(`[zh:${ZH32}] opc_department=dev`), { env: {} });
    expect(mockCreateRoutedTask.mock.calls[0][1].metadata.headed_manual).toBe(true);
  });

  it('QIUMI_DISPATCH_ENABLED=true → 入账不再写 headed_manual=true（门放开，PR3 路由接管派发）', async () => {
    mockNotionReq
      .mockResolvedValueOnce({ results: [], has_more: false })
      .mockResolvedValueOnce(zhPage)
      .mockResolvedValueOnce({ results: [], has_more: false })
      .mockResolvedValue({});
    mockCreateRoutedTask.mockResolvedValue({ task: { id: 'c2c2c2c2-1111-2222-3333-444444444444' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(`[zh:${ZH32}] opc_department=dev`), {
      env: { QIUMI_DISPATCH_ENABLED: 'true' },
    });
    // 写 false 与不写等价（dispatch-helpers 谓词是 COALESCE(...,'false') <> 'true'），
    // 这里钉住"落地的值不是 true"，实现选哪种都不该让任务被第一道闸拦住。
    expect(mockCreateRoutedTask.mock.calls[0][1].metadata.headed_manual).not.toBe(true);
  });

  it('[en-native] 行 → origin=en，中文页 id 从中文表按 [en:<id32>] 反查', async () => {
    mockNotionReq
      .mockResolvedValueOnce({ results: [], has_more: false })  // en 正文
      .mockResolvedValueOnce({ results: [zhPage], has_more: false }) // 中文表 query by 备注 contains [en:]
      .mockResolvedValueOnce({ results: [], has_more: false }) // zh 正文完整且为空
      .mockResolvedValue({});
    mockCreateRoutedTask.mockResolvedValue({ task: { id: 'b7efdbff-0ab0-46f3-8009-64c8cb9898d6' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const r = await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage('英文原生 [en-native]'), { env: {} });
    expect(r.kind).toBe('qiumi_task');
    expect(mockCreateRoutedTask.mock.calls[0][1].metadata).toMatchObject({ origin: 'en', tenant_id: 'default' });
  });

  it('已带 brain: 的行幂等跳过；非标记行走同一原生接单入口', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(`[zh:${ZH32}] · brain:15f42776-8d1b-430d-b27a-38a480b93151 ✓已接管`), { env: {} }))
      .toEqual({ taskId: null, kind: 'skipped' });
    mockNotionReq.mockResolvedValueOnce({ results: [], has_more: false }).mockResolvedValue({});
    mockCreateRoutedTask.mockResolvedValue({ task: { id: 'dddddddd-1111-2222-3333-444444444444' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const r = await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage('普通排单'), { env: {} });
    expect(r.kind).toBe('qiumi_task');
    expect(mockCreateRoutedTask.mock.calls[0][1]).toMatchObject({ requested_task_type: 'qiumi_task', task: expect.objectContaining({executor_kind:'external-worker'}), mutation_intent: 'none' });
    expect(mockCreateRoutedTask.mock.calls[0][1].metadata).toMatchObject({dedup_by_notion_page:'true',native_agent_content:{complete:true,empty_body:true}});
    expect(mockQuery.mock.calls.some((c) => /status='blocked'/.test(c[0]))).toBe(false);
  });

  it('正文为空（Description 只剩同步标记）→ 兜底描述含标题且 ≥20 字符，不会被 pre-flight 判「太短」连吃三振', async () => {
    mockNotionReq
      .mockResolvedValueOnce({ results: [], has_more: false })  // en 正文为空
      .mockResolvedValueOnce(zhPage)           // GET zh page
      .mockResolvedValueOnce({ results: [], has_more: false })  // zh 正文为空
      .mockResolvedValue({});
    mockCreateRoutedTask.mockResolvedValue({ task: { id: '15f42776-8d1b-430d-b27a-38a480b93151' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(`[zh:${ZH32}]`), { env: {} });
    const { description } = mockCreateRoutedTask.mock.calls[0][1];
    // pre-flight-check.js: 非系统类型 description.trim().length < 20 即 issue → 三振进 blocked
    expect(description.trim().length).toBeGreaterThanOrEqual(20);
    expect(description).toContain('用 Claude Code 把首页按钮改蓝');
    expect(description).not.toContain(`[zh:${ZH32}]`); // 同步标记不是正文
  });

  it('正文与标题都空（英文 Name 只有 [P1] 前缀、反查不到中文行）→ 兜底描述用页 id 填充，仍 ≥20 字符', async () => {
    mockNotionReq
      .mockResolvedValueOnce({ results: [], has_more: false })  // en 正文为空
      .mockResolvedValueOnce({ results: [], has_more: false })  // 中文表 [en:] 反查未命中 → zh=null
      .mockResolvedValue({});
    mockCreateRoutedTask.mockResolvedValue({ task: { id: 'b7efdbff-0ab0-46f3-8009-64c8cb9898d6' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const page = enPage('[en-native]');
    page.properties.Name = { title: [{ plain_text: '[P1]' }] };
    await ingestDelegatedPage({ query: mockQuery }, 'tok', page, { env: {} });
    const { description } = mockCreateRoutedTask.mock.calls[0][1];
    expect(description.trim().length).toBeGreaterThanOrEqual(20);
    expect(description).toContain('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  it('pullMarkedNotionTasks 只查带标记的 Delegated 行', async () => {
    mockNotionReq.mockResolvedValueOnce({ results: [], has_more: false }).mockResolvedValueOnce({ results: [], has_more: false });
    const { pullMarkedNotionTasks } = await import('../notion-push-sync.js');
    const r = await pullMarkedNotionTasks({ query: mockQuery }, 'tok', { env: {} });
    expect(r).toEqual({ ingested: 0, skipped: 0 });
    const body = mockNotionReq.mock.calls[0][3];
    expect(body.filter.and).toEqual(expect.arrayContaining([{ property: 'Status', status: { equals: 'Delegated' } }]));
    expect(JSON.stringify(body.filter)).toMatch(/\[zh:|\[en-native\]/);
  });

  it('writeStatusReceipt：超长正文(8000字)回执必须保留完整 brain: 标记尾巴（不被 1900 截断吃掉），第二轮幂等跳过不再 PATCH', async () => {
    mockNotionReq
      .mockResolvedValueOnce({ results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: '正文' }] } }], has_more: false }) // en 正文
      .mockResolvedValueOnce(zhPage)   // GET zh page
      .mockResolvedValueOnce({ results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: '中文正文' }] } }], has_more: false }) // zh 正文
      .mockResolvedValue({});          // PATCH zh / PATCH en
    mockCreateRoutedTask.mockResolvedValue({ task: { id: '15f42776-8d1b-430d-b27a-38a480b93151' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage, pullMarkedNotionTasks } = await import('../notion-push-sync.js');
    const longBase = `[zh:${ZH32}] ${'A'.repeat(8000)}`;
    await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(longBase), { env: {} });
    const enPatch = mockNotionReq.mock.calls.find((c) => c[1] === '/pages/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' && c[2] === 'PATCH')[3];
    const content = enPatch.properties.Description.rich_text[0].text.content;
    expect(content.length).toBeLessThanOrEqual(1900);
    expect(content).toMatch(/brain:15f42776-8d1b-430d-b27a-38a480b93151 ✓已接管$/);

    // 第二轮：页面 Description 已是写回后的 content（含完整 brain: 标记）→ 应被幂等跳过，不再 PATCH/建任务
    mockNotionReq.mockReset();
    mockCreateRoutedTask.mockReset();
    mockNotionReq.mockResolvedValueOnce({ results: [enPage(content)], has_more: false }).mockResolvedValueOnce({ results: [], has_more: false });
    const r2 = await pullMarkedNotionTasks({ query: mockQuery }, 'tok', { env: {} });
    expect(r2).toEqual({ ingested: 0, skipped: 1 });
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
    expect(mockNotionReq.mock.calls.some((c) => c[2] === 'PATCH')).toBe(false);
  });
});

describe('EN_TASKS_DB 与 NOTION_TASKS_DB 同值守卫（notion-gtd-sync.js 硬编码常量，避免循环依赖，用测试钉住同值）', () => {
  it('notion-gtd-sync.EN_TASKS_DB === notion-push-sync.NOTION_TASKS_DB', async () => {
    const { NOTION_TASKS_DB } = await import('../notion-push-sync.js');
    const { EN_TASKS_DB } = await import('../notion-gtd-sync.js');
    expect(EN_TASKS_DB).toBe(NOTION_TASKS_DB);
  });
});

describe('注册表：qiumi_task 第二道闸 PR3 放开（tick 可选中，改由 dispatchQiumiTask 接管）', () => {
  it('TICK_DISPATCH_EXCLUDED 不再含 qiumi_task', async () => {
    const R = await import('../lib/task-type-registry.js');
    expect(
      R.TICK_DISPATCH_EXCLUDED,
      'qiumi_task 还在 tick 排除名单里——路由接线了也永远选不中这类任务',
    ).not.toContain('qiumi_task');
  });
});

/**
 * 双闸守卫（plan「补充一」）：第二道闸放开之后，qiumi_task 能不能被 tick 选中，
 * 只剩 `payload.headed_manual` 这一道门。这个 describe 把「门」和「读门的谓词」钉在一起：
 * 任何一头被摘掉（入账恒写 false / dispatch-helpers 不再读 headed_manual），
 * QIUMI_DISPATCH_ENABLED 就成了摆设，未放开的机器上任务会被 tick 抢跑。
 */
describe('双闸守卫：QIUMI_DISPATCH_ENABLED 未开时 qiumi_task 不可被 tick 选中', () => {
  it('门关 → 入账产物 payload.headed_manual === true', async () => {
    mockQuery.mockReset(); mockNotionReq.mockReset(); mockCreateRoutedTask.mockReset();
    mockNotionReq
      .mockResolvedValueOnce({ results: [], has_more: false })
      .mockResolvedValueOnce(zhPage)
      .mockResolvedValueOnce({ results: [], has_more: false })
      .mockResolvedValue({});
    mockCreateRoutedTask.mockResolvedValue({ task: { id: 'c3c3c3c3-1111-2222-3333-444444444444' } });
    mockQuery.mockResolvedValue({ rows: [] });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    await ingestDelegatedPage({ query: mockQuery }, 'tok', enPage(`[zh:${ZH32}] opc_department=dev`), {
      env: { QIUMI_DISPATCH_ENABLED: 'false' },
    });
    // metadata 即入库 payload（work-routing-store.createRoutedTask：payload = {...metadata, ...task.payload}）
    expect(
      mockCreateRoutedTask.mock.calls[0][1].metadata.headed_manual,
      '门没生效——未放开的机器上任务落地就是可派发的',
    ).toBe(true);
  });

  it('候选 SQL 仍带排除 headed_manual 的谓词（门的读方还在）', async () => {
    const { readFileSync } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'dispatch-helpers.js'), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(--|\/\/|\*|\/\*)/.test(line))
      .join('\n');
    expect(
      src,
      'dispatch-helpers 的候选 SQL 不再读 payload.headed_manual——第一道闸整条失效',
    ).toMatch(/COALESCE\(t\.payload->>'headed_manual', 'false'\)\s*<>\s*'true'/);
  });
});

describe('注册表：qiumi_task 此刀进 VALID_TASK_TYPES', () => {
  it('VALID_TASK_TYPES 含 qiumi_task', async () => {
    const R = await import('../lib/task-type-registry.js');
    expect(R.VALID_TASK_TYPES).toContain('qiumi_task');
  });
});


describe('旧 Workflow relation 执行桥退役', () => {
  beforeEach(() => { mockQuery.mockReset(); mockNotionReq.mockReset(); mockCreateRoutedTask.mockReset(); });
  it.each(['webhook', 'ssh', 'future'])('%s 只回写退役回执，零查库及派发', async channel => {
    const page = enPage('原始任务内容 · ⚠ 派发未成(旧错误)');
    page.properties.Workflow = { relation: [{ id: 'legacy-workflow' }] };
    page.properties['Plan Date'] = { date: { start: channel === 'future' ? '2099-01-01' : '2000-01-01' } };
    const execFn = vi.fn(); const fetchFn = vi.fn(); const readTemplateFn = vi.fn();
    mockQuery.mockResolvedValue({ rows: [{ wf_id: 'old', dispatch: { channel, machine: 'xian-mac-m4', command: 'old-command', webhook_url: 'https://retired.invalid' } }] });
    mockNotionReq.mockResolvedValue({ results: [], has_more: false });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const result = await ingestDelegatedPage({ query: mockQuery }, 'tok', page, { execFn, fetchFn, readTemplateFn, env: { N8N_V4_WEBHOOK_URL: 'https://retired.invalid' } });
    expect(result).toEqual({ taskId: null, kind: 'retired' });
    for (const fn of [mockQuery, mockCreateRoutedTask, execFn, fetchFn, readTemplateFn]) expect(fn).not.toHaveBeenCalled();
    expect(mockNotionReq).toHaveBeenCalledOnce();
    const patch = mockNotionReq.mock.calls[0];
    expect(patch.slice(1,3)).toEqual([`/pages/${page.id}`, 'PATCH']);
    const text = patch[3].properties.Description.rich_text[0].text.content;
    expect(text).toContain('原始任务内容'); expect(text).toContain('n8n_retired');
    expect(text).not.toMatch(/run:notion-|brain:|到点自动派发/); expect(patch[3].properties).not.toHaveProperty('Status');
    page.properties.Description.rich_text = [{ plain_text: text }];
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page)).toEqual({ taskId: null, kind: 'retired' });
    expect(mockNotionReq).toHaveBeenCalledOnce();
  });
  it('现代 marked 行带 Workflow relation 仍走 Brain 账房并回执', async () => {
    const page = enPage('[en-native] 明确任务'); page.properties.Workflow = { relation: [{ id: 'legacy-workflow' }] };
    mockNotionReq.mockResolvedValue({ results: [], has_more: false }); mockQuery.mockResolvedValue({ rows: [] });
    mockCreateRoutedTask.mockResolvedValue({ task: { id: 'modern-task' } });
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page, { env: {} })).toEqual({ taskId: 'modern-task', kind: 'qiumi_task' });
    expect(mockCreateRoutedTask.mock.calls[0][1].requested_task_type).toBe('qiumi_task');
    expect(JSON.stringify(mockNotionReq.mock.calls)).toContain('brain:modern-task ✓已接管');
  });
});

describe('Notion 101 explicit dispatch through the existing published Worker', () => {
  const tenant = 'default';
  const body = '公司：悦升\n关键词：AI办公';
  const env = { NOTION_LEADGEN_101_BINDINGS: JSON.stringify({ 悦升: {
    tenant_id: tenant,
    workflow_id: 'b1000000-0000-4000-8000-000000000101',
    release_id: '61a9990e-d7ca-4c67-8a5e-f552879418fc',
    binding_key: 'yuesheng_cloud',
  } }) };
  const page = () => ({ ...enPage('[leadgen-101]'), id: '3bf10100-1bcb-4572-b187-09b864390021' });
  beforeEach(() => { mockQuery.mockReset().mockResolvedValue({ rows: [] }); mockNotionReq.mockReset(); mockCreateRoutedTask.mockReset(); });

  it('repairs the source acknowledgement after a successful commit without rereading the changed page body', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const createFoundationTask = vi.fn();
    const id = '9c00babb-5f42-487f-9068-3969a83b6d42';
    mockQuery.mockResolvedValueOnce({ rows: [{ id }] });
    mockNotionReq.mockResolvedValueOnce({});
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page(), { env, createFoundationTask }))
      .toEqual({ taskId: id, kind: 'workflow_dispatch' });
    expect(mockNotionReq.mock.calls[0][2]).toBe('PATCH');
    expect(mockNotionReq.mock.calls[0][3].properties.Description.rich_text[0].text.content).toContain('brain:' + id);
    expect(createFoundationTask).not.toHaveBeenCalled();
  });

  const targetTenant = '8d760098-abb7-43d5-ae95-dad7936e657f';
  const sourceDatabase = 'd5bc40c2-ba63-82ef-965a-8153b7ad81a0';
  const scopedEnv = () => {
    const bindings = JSON.parse(env.NOTION_LEADGEN_101_BINDINGS);
    bindings.悦升 = { ...bindings.悦升, tenant_id: targetTenant, source_tenant_id: 'default' };
    return { NOTION_LEADGEN_101_BINDINGS: JSON.stringify(bindings) };
  };
  const bodyResult = () => ({results:[{type:'paragraph',paragraph:{rich_text:[{plain_text:body}]}}],has_more:false});

  it('checks the exact destination for receipt repair and never resubmits the existing task', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const source = {...page(),parent:{type:'database_id',database_id:sourceDatabase}};
    const id = '9c00babb-5f42-487f-9068-3969a83b6d42';
    const createFoundationTask = vi.fn();
    mockQuery.mockImplementation(async (_, values) => ({rows: values?.[1] === targetTenant ? [{id}] : []}));
    mockNotionReq.mockImplementation(async (_, path, method) => method === 'GET' ? bodyResult() : {});
    expect(await ingestDelegatedPage({query:mockQuery},'tok',source,{
      env:scopedEnv(),createFoundationTask,now:()=>new Date('2026-09-25'),
    })).toEqual({taskId:id,kind:'workflow_dispatch'});
    expect(mockQuery.mock.calls.map(([,values])=>values[1])).toEqual([targetTenant]);
    expect(mockNotionReq.mock.calls.filter(([, ,method])=>method==='PATCH')[0][3].properties.Description.rich_text[0].text.content).toContain('brain:'+id);
    expect(createFoundationTask).not.toHaveBeenCalled();
  });

  it.each(['102','103'])('repairs the %s receipt in the bound company tenant without dispatching twice',async stage=>{
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const source={...enPage('[leadgen-'+stage+']'),id:page().id,parent:{type:'database_id',database_id:sourceDatabase}};
    const bindings=JSON.parse(scopedEnv().NOTION_LEADGEN_101_BINDINGS);
    bindings.悦升.source_tenant_stage=stage;
    const createFoundationTask=vi.fn();
    const id='9c00babb-5f42-487f-9068-3969a83b6d42';
    mockQuery.mockImplementation(async (_,values)=>({rows:values?.[1]===targetTenant&&values?.[2]==='notion_leadgen_'+stage?[{id}]:[]}));
    mockNotionReq.mockImplementation(async (_,path,method)=>method==='GET'
      ?{results:[{type:'paragraph',paragraph:{rich_text:[{plain_text:'公司：悦升\n来源运行：observed-source'}]}}],has_more:false}
      :{});
    expect(await ingestDelegatedPage({query:mockQuery},'tok',source,{
      env:{['NOTION_LEADGEN_'+stage+'_BINDINGS']:JSON.stringify(bindings)},createFoundationTask,
    })).toEqual({taskId:id,kind:'workflow_dispatch'});
    expect(createFoundationTask).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.map(([,values])=>values[1])).toEqual([targetTenant]);
  });

  it('accepts a real English Tasks parent and preserves the target tenant on new 101 work', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const source = {...page(),parent:{type:'database_id',database_id:sourceDatabase}};
    const id = '9c00babb-5f42-487f-9068-3969a83b6d42';
    const createFoundationTask = vi.fn(async () => ({task:{id}}));
    mockNotionReq.mockResolvedValueOnce(bodyResult()).mockResolvedValueOnce({});
    expect(await ingestDelegatedPage({query:mockQuery},'tok',source,{
      env:scopedEnv(),createFoundationTask,now:()=>new Date('2026-09-25'),
    })).toEqual({taskId:id,kind:'workflow_dispatch'});
    expect(createFoundationTask.mock.calls[0][2]).toEqual({notionPageId:source.id,notionTenantId:targetTenant});
  });

  it('does not recover or create a scoped task for a page outside English Tasks', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const source = {...page(),parent:{type:'database_id',database_id:'00000000-0000-4000-8000-000000000001'}};
    const createFoundationTask = vi.fn();
    mockNotionReq.mockResolvedValueOnce(bodyResult()).mockResolvedValueOnce({});
    expect(await ingestDelegatedPage({query:mockQuery},'tok',source,{
      env:scopedEnv(),createFoundationTask,now:()=>new Date('2026-09-25'),
    })).toEqual({taskId:null,kind:'blocked'});
    expect(mockQuery).not.toHaveBeenCalled();
    expect(createFoundationTask).not.toHaveBeenCalled();
  });

  it('before Plan Date keeps the source row scheduled and creates no executable task', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const createFoundationTask = vi.fn();
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page(), {
      env, createFoundationTask, now: () => new Date('2026-09-24T08:59:00.000+08:00'),
    })).toEqual({ taskId: null, kind: 'scheduled' });
    expect(createFoundationTask).not.toHaveBeenCalled();
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
    expect(mockNotionReq).not.toHaveBeenCalled();
  });

  it('after Plan Date end records the reason without starting a task', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const createFoundationTask = vi.fn();
    const source = page();
    source.properties['Plan Date'].date.end = '2026-09-24T09:30:00+08:00';
    mockNotionReq.mockResolvedValueOnce({});
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', source, {
      env, createFoundationTask, now: () => new Date('2026-09-24T10:00:00+08:00'),
    })).toEqual({ taskId: null, kind: 'blocked' });
    expect(mockNotionReq.mock.calls[0][3].properties.Status.status.name).toBe('Blocked');
    expect(createFoundationTask).not.toHaveBeenCalled();
  });

  it('uses trusted binding and writes acknowledgement to the actual source row', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const createFoundationTask = vi.fn().mockResolvedValue({ task: { id: '9c00babb-5f42-487f-9068-3969a83b6d42' } });
    mockNotionReq.mockResolvedValueOnce({results: [{type: 'paragraph', paragraph: {rich_text: [{plain_text: body}]}}], has_more: false})
      .mockResolvedValueOnce({});
    const source = page();
    const result = await ingestDelegatedPage({ query: mockQuery }, 'tok', source, {
      env, createFoundationTask, now: () => new Date('2026-09-24T09:00:00.000+08:00'),
    });
    expect(result).toEqual({taskId: '9c00babb-5f42-487f-9068-3969a83b6d42', kind: 'workflow_dispatch'});
    expect(createFoundationTask.mock.calls[0][1].input).toEqual({binding_key: 'yuesheng_cloud', business: {keyword: 'AI办公', max_candidates: 1}});
    expect(createFoundationTask.mock.calls[0][2]).toEqual({notionPageId: source.id, notionTenantId: tenant});
    expect(mockNotionReq.mock.calls[1][3].properties.Description.rich_text[0].text.content).toContain('brain:' + result.taskId);
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
  });

  it('missing trusted binding remains blocked and does not fall into the general Agent queue', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const createFoundationTask = vi.fn();
    mockNotionReq.mockResolvedValueOnce({results: [{type: 'paragraph', paragraph: {rich_text: [{plain_text: body}]}}], has_more: false})
      .mockResolvedValueOnce({});
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page(), {env: {}, createFoundationTask, now: () => new Date('2026-09-25')})).toEqual({taskId: null, kind: 'blocked'});
    expect(mockNotionReq.mock.calls[1][3].properties.Status.status.name).toBe('Blocked');
    expect(createFoundationTask).not.toHaveBeenCalled();
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
  });
});

describe('Notion 102、103、104 保留独立派单入口', () => {
  beforeEach(() => { mockQuery.mockReset().mockResolvedValue({ rows: [] }); mockNotionReq.mockReset(); mockCreateRoutedTask.mockReset(); });

  it('同时标两个阶段时拦截，且不会调任何执行器',async()=>{
    const {ingestDelegatedPage}=await import('../notion-push-sync.js');
    mockNotionReq.mockResolvedValueOnce({});
    const result=await ingestDelegatedPage({query:mockQuery},'tok',enPage('[leadgen-101] [leadgen-102]'));
    expect(result).toEqual({taskId:null,kind:'blocked'});
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockNotionReq.mock.calls[0][3].properties.Description.rich_text[0].text.content).toContain('只接一个获客 Workflow');
  });

  it.each([
    ['102','公司：悦升\n来源运行：verified-101'],
    ['103','公司：悦升\n来源运行：verified-102'],
    ['104','公司：悦升\n原订单：reczz28dTuRDYn9s'],
  ])('%s 没有自己的已登记执行端时只回写原页', async (code, body) => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const source = enPage('[leadgen-' + code + ']');
    mockNotionReq.mockResolvedValueOnce({results: [{type:'paragraph',paragraph:{rich_text:[{plain_text:body}]}}],has_more:false})
      .mockResolvedValueOnce({});
    const result = await ingestDelegatedPage({query:mockQuery},'tok',source,{env:{},now:()=>new Date('2026-09-25')});
    expect(result).toEqual({taskId:null,kind:'blocked'});
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
    expect(mockNotionReq.mock.calls[1][1]).toBe('/pages/'+source.id);
    expect(mockNotionReq.mock.calls[1][3].properties.Description.rich_text[0].text.content).toContain(code + ' 未派发');
  });

  it.each([
    ['102', '来源运行：test-discovery', 'douyin_video_processing'],
    ['103', '来源运行：test-collection', 'douyin_comment_scoring'],
    ['104', '原订单：recTestOrder', 'douyin_lead_outreach'],
  ])('%s 只读取对应发布绑定并在 Notion 原页记下 Brain 任务', async (stage, field, workflowKey) => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const page = { ...enPage(`[leadgen-${stage}]`), id:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    const tenant = 'tenant-yuesheng';
    const id = '12345678-1234-4234-8234-123456781234';
    const release = '12345678-4321-4234-8234-123456781234';
    const bindings = { 悦升: { tenant_id: tenant, workflow_id: id, release_id: release, binding_key: 'approved' } };
    mockNotionReq.mockResolvedValueOnce({ results: [{ type:'paragraph', paragraph:{ rich_text:[{ plain_text:`公司：悦升\n${field}` }] } }], has_more:false })
      .mockResolvedValueOnce({});
    const createFoundationTask = vi.fn(async () => ({ task: { id } }));
    const result = await ingestDelegatedPage({ query:mockQuery }, 'tok', page, {
      env: {
        NOTION_TENANT_MAP: JSON.stringify({ d5bc40c2ba6382ef965a8153b7ad81a0: tenant }),
        [`NOTION_LEADGEN_${stage}_BINDINGS`]: JSON.stringify(bindings),
      },
      now:()=>new Date('2026-09-25'), createFoundationTask,
    });
    expect(result).toEqual({ taskId:id, kind:'workflow_dispatch' });
    expect(createFoundationTask.mock.calls[0][2]).toEqual({ notionPageId:page.id, notionTenantId:tenant, notionWorkflowKey:workflowKey });
    expect(mockNotionReq.mock.calls[1][1]).toBe('/pages/'+page.id);
    expect(mockNotionReq.mock.calls[1][3].properties.Description.rich_text[0].text.content).toContain(`brain:${id}`);
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
  });
});

describe('Notion 通用 Workflow 入账', () => {
  const database = 'd5bc40c2-ba63-82ef-965a-8153b7ad81a0';
  const pageId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const release = '12345678-4321-4234-8234-123456781234';
  const targetTenant = 'tenant-authorized';
  const definition = {
    source_tenant_id: 'default', tenant_id: targetTenant, release_id: release,
    fixed_input: { binding_key: 'team-route' },
  };
  beforeEach(() => { mockQuery.mockReset(); mockNotionReq.mockReset(); mockCreateRoutedTask.mockReset(); });

  const page = (description) => ({ ...enPage(description), id: pageId, parent: { type: 'database_id', database_id: database } });
  const body = (text) => ({ results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: text }] } }], has_more: false });
  it.each([
    [true, '订阅', 'subscription'], [true, 'API', 'api-only'], [true, '自动', 'auto'],
    [false, 'Subscription', 'subscription'], [false, 'Auto', 'auto'], [false, 'API', 'api-only'],
    [false, '未知', null],
  ])('执行方式从原单读取 zh=%s %s', async (zh, label, expected) => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const { GTD_DB_ID } = await import('../notion-gtd-sync.js');
    const marker = '[workflow:demo]';
    const original = {...zhPage, id:'78900000-0000-4000-8000-000000000001',
      parent:{type:'database_id',database_id:GTD_DB_ID}, properties:{
        ...zhPage.properties, 备注:{rich_text:[{plain_text:marker}]}, 状态:{status:{name:'委派'}},
        OpenClaw任务号:{rich_text:[{plain_text:'en:'+pageId.replaceAll('-','')}]},
        执行方式:{select:{name:label}},'执行 Agent / Workflow':{relation:[]},
      }};
    const en = page(zh ? '[zh:'+original.id.replaceAll('-','')+'] '+marker : marker);
    en.properties['Execution Mode']={select:{name:zh?'API':label}};
    mockNotionReq.mockImplementation(async (_, route, method) => method==='PATCH' ? {}
      : route==='/pages/'+original.id ? original : body('{}'));
    mockQuery.mockResolvedValue({rows:[{workflow_id:release,release_id:release,target:'studio/demo',
      environment:'production',runtime:{profile_ref:{repo:'org/skills'}}}]});
    const createFoundationTask=vi.fn().mockResolvedValue({task:{id:release}});
    const result=await ingestDelegatedPage({query:mockQuery},'tok',en,{createFoundationTask,env:{
      NOTION_FOUNDATION_SCOPES:JSON.stringify([{source_database_id:zh?GTD_DB_ID:database,
        source_tenant_id:'default',tenant_id:targetTenant,machine_id:'studio',repo:'org/skills'}]),
    }});
    expect(result.kind).toBe(expected?'workflow_dispatch':'blocked');
    if(expected)expect(createFoundationTask.mock.calls[0][2].notionFoundation.executionMode).toBe(expected);
    else expect(createFoundationTask).not.toHaveBeenCalled();
  });

  it.each([
    ['registered_alpha', { source_tenant_id: 'default' }],
    ['registered_beta', { source_tenant_id: 'default' }],
    ['registered_alpha', { source_tenant_ids: ['default', 'team-zh'] }],
  ])('按已绑定的 %s 调用同一通用入口', async (key, source) => {
    const workflowId = '12345678-1234-4234-8234-123456781234';
    const createFoundationTask = vi.fn().mockResolvedValue({ task: { id: workflowId } });
    mockNotionReq.mockResolvedValueOnce(body('{"business":{"label":"只读验收"}}')).mockResolvedValue({});
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page(`[workflow:${key}]`), {
      env: { NOTION_FOUNDATION_BINDINGS: JSON.stringify({ [key]: {
        tenant_id: targetTenant, release_id: release, fixed_input: definition.fixed_input, workflow_id: workflowId, ...source,
      } }) },
      createFoundationTask,
    })).toEqual({ kind: 'workflow_dispatch', taskId: workflowId });
    expect(createFoundationTask).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      workflow_id: workflowId, release_id: release, input: { binding_key: 'team-route', business: { label: '只读验收' } },
    }), { notionFoundation: { pageId, tenantId: targetTenant, workflowKey: key, managedBindingKey:'team-route' } });
    expect(mockNotionReq.mock.calls[1][3].properties.Description.rich_text[0].text.content).toContain(`brain:${workflowId}`);
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
  });

  it.each([
    ['default', { source_tenant_id: 'default' }],
    ['team-zh', { source_tenant_ids: ['default', 'team-zh'] }],
  ])('中文来源 %s 只从配对原页读取输入并登记同一个通用 Workflow', async (tenant, source) => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const { GTD_DB_ID } = await import('../notion-gtd-sync.js');
    const workflowId = '12345678-1234-4234-8234-123456781234';
    const key = 'registered_alpha';
    const marker = `[workflow:${key}]`;
    const sourcePage = {
      ...zhPage, id: '78900000-0000-4000-8000-000000000001', parent: { type: 'database_id', database_id: GTD_DB_ID },
      properties: {
        ...zhPage.properties,
        备注: { rich_text: [{ plain_text: marker }] },
        状态: { status: { name: '委派' } },
        OpenClaw任务号: { rich_text: [{ plain_text: 'en:' + pageId.replaceAll('-', '') }] },
      },
    };
    const createFoundationTask = vi.fn().mockResolvedValue({ task: { id: workflowId } });
    mockNotionReq.mockImplementation(async (_token, route, method) => {
      if (method === 'PATCH') return {};
      if (route === '/pages/' + sourcePage.id) return sourcePage;
      if (route.startsWith('/blocks/' + sourcePage.id + '/children')) return body('{"business":{"label":"中文原页"}}');
      throw Error('读取了错误的输入页面');
    });

    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page(`[zh:${sourcePage.id.replaceAll('-', '')}] ${marker}`), {
      env: {
        NOTION_TENANT_MAP: JSON.stringify({ [GTD_DB_ID]: tenant }),
        NOTION_FOUNDATION_BINDINGS: JSON.stringify({ [key]: {
          tenant_id: targetTenant, release_id: release, fixed_input: definition.fixed_input, workflow_id: workflowId, ...source,
        } }),
      },
      createFoundationTask,
    })).toEqual({ kind: 'workflow_dispatch', taskId: workflowId });
    expect(createFoundationTask).toHaveBeenCalledTimes(1);
    expect(createFoundationTask).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      workflow_id: workflowId, release_id: release,
      input: { binding_key: 'team-route', business: { label: '中文原页' } },
    }), { notionFoundation: { pageId, zhPageId: sourcePage.id, tenantId: targetTenant, workflowKey: key, managedBindingKey:'team-route' } });
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
  });

  it.each([
    { source_tenant_ids: ['other'] },
    { source_tenant_id: 'default', source_tenant_ids: ['default', 'team-zh'] },
    { source_tenant_ids: ['default', null] },
  ])('来源未获明确授权或配置存在歧义时拒绝派单 %j', async source => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const createFoundationTask = vi.fn();
    mockNotionReq.mockResolvedValueOnce(body('{}')).mockResolvedValueOnce({});
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page('[workflow:known]'), {
      env: { NOTION_FOUNDATION_BINDINGS: JSON.stringify({ known: {
        tenant_id: targetTenant, release_id: release, workflow_id: release, ...source,
      } }) }, createFoundationTask,
    })).toEqual({ kind: 'blocked', taskId: null });
    expect(createFoundationTask).not.toHaveBeenCalled();
  });

  it('中文原页绑定了其他英文页时，不接受抄录的镜像标记', async () => {
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const { GTD_DB_ID } = await import('../notion-gtd-sync.js');
    const zhId = '78900000-0000-4000-8000-000000000001';
    const key = 'registered_alpha';
    const marker = `[workflow:${key}]`;
    const createFoundationTask = vi.fn();
    mockNotionReq.mockResolvedValueOnce({
      ...zhPage, id: zhId, parent: { type: 'database_id', database_id: GTD_DB_ID },
      properties: {
        ...zhPage.properties,
        备注: { rich_text: [{ plain_text: marker }] },
        状态: { status: { name: '委派' } },
        OpenClaw任务号: { rich_text: [{ plain_text: 'en:' + '0'.repeat(32) }] },
      },
    }).mockResolvedValueOnce({});
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page(`[zh:${zhId.replaceAll('-', '')}] ${marker}`), {
      env: { NOTION_FOUNDATION_BINDINGS: JSON.stringify({ [key]: {
        ...definition, workflow_id: '12345678-1234-4234-8234-123456781234',
      } }) }, createFoundationTask,
    })).toEqual({ kind: 'blocked', taskId: null });
    expect(createFoundationTask).not.toHaveBeenCalled();
    expect(mockNotionReq.mock.calls.map(([, route, method]) => [route, method])).toEqual([
      ['/pages/' + zhId, 'GET'],
      ['/pages/' + pageId, 'PATCH'],
    ]);
  });

  it.each([
    ['[workflow:missing]', '{}'],
    ['[workflow:known] [leadgen-101]', '{}'],
    ['[workflow:known] [workflow:known]', '{}'],
    ['[workflow:known]', '{"binding_key":"another-tenant"}'],
  ])('无授权或输入冲突时留在原页并拒绝派单 %s %s', async (description, input) => {
    mockNotionReq.mockImplementation(async (_token, _path, method) => method === 'PATCH' ? {} : body(input));
    const { ingestDelegatedPage } = await import('../notion-push-sync.js');
    const createFoundationTask = vi.fn();
    expect(await ingestDelegatedPage({ query: mockQuery }, 'tok', page(description), {
      env: { NOTION_FOUNDATION_BINDINGS: JSON.stringify({ known: {
        ...definition, workflow_id: '12345678-1234-4234-8234-123456781234',
      } }) }, createFoundationTask,
    })).toEqual({ kind: 'blocked', taskId: null });
    expect(createFoundationTask).not.toHaveBeenCalled();
    expect(mockCreateRoutedTask).not.toHaveBeenCalled();
    expect(mockNotionReq.mock.lastCall[3].properties.Status.status.name).toBe('Blocked');
  });
});
