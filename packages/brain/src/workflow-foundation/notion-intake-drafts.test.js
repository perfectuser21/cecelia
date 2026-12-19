import { describe, expect, it, vi, beforeEach } from 'vitest';
import { syncIntakeDrafts } from './notion-intake-drafts.js';
import { humanPlan, sourceFor } from './enterprise-intake.js';

vi.mock('./enterprise-intake.js', () => ({ humanPlan: vi.fn(), sourceFor: vi.fn(), sourceTenantFor: () => 'abc' }));
const databaseId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const since = '2026-12-10T00:00:00Z';
const now = Date.parse(since) + 300000;
const env = { NOTION_TENANT_MAP: JSON.stringify({ [databaseId.replaceAll('-', '')]: 'abc' }) };
const plan = { key: 'sample', mode: 'confirm', ready: true, form: '数量：3', input: { count: 3 } };
const text = content => ({ type: 'text', text: { content } });

function fixture() {
  const p = {
    名称: { title: [text('采三条')] }, 状态: { status: { name: '收集' } },
    OpenClaw任务号: { rich_text: [] }, 归档: { checkbox: false },
    备注: { rich_text: [] }, OpenClaw结果: { rich_text: [] },
  };
  const page = { id: 'p', parent: { database_id: databaseId }, created_time: since, last_edited_time: since, properties: p };
  const blocks = [];
  const notionReq = vi.fn(async (_token, path, method, body) => {
    if (path.endsWith('/query')) return { results: [structuredClone(page)], has_more: false };
    if (path === '/pages/p') {
      if (method === 'PATCH') Object.assign(p, body.properties);
      return structuredClone(page);
    }
    if (path.startsWith('/blocks/p/children')) {
      if (method === 'PATCH') blocks.push(...body.children);
      return { results: structuredClone(blocks), has_more: false };
    }
    throw Error(path);
  });
  const queryAll = async (request, token, db, filter) => (await request(token, '/databases/' + db + '/query', 'POST', { filter })).results;
  const run = () => syncIntakeDrafts({ queryAll, databaseId, token: 't', notionReq, env, now: () => now });
  return { p, page, blocks, run, notionReq };
}
beforeEach(() => {
  sourceFor.mockReset().mockReturnValue({ tenant_id: 'abc', since });
  humanPlan.mockReset().mockReturnValue(plan);
});

describe('中文任务收集', () => {
  it('未启用时不读收集页', async () => {
    sourceFor.mockReturnValue(null);
    const f = fixture();
    await f.run();
    expect(sourceFor).toHaveBeenCalledWith(databaseId, 'abc', env);
    expect(f.notionReq).not.toHaveBeenCalled();
  });
  it('仅新增空白页生成一次，保留备注和人工正文修改', async () => {
    const f = fixture();
    f.p.备注.rich_text.push(text('原备注'));
    await f.run();
    expect(f.notionReq.mock.calls[0][3].filter.and).toContainEqual({ timestamp: 'created_time', created_time: { on_or_after: since } });
    expect(f.p.备注.rich_text[0]).toEqual(text('原备注'));
    expect(JSON.stringify(f.p.备注)).toContain('[workflow:sample]');
    expect(f.blocks[0].paragraph.rich_text[0]).toEqual(text(plan.form));
    f.blocks[0].paragraph.rich_text[0] = text('数量：7');
    await f.run();
    expect(f.blocks).toHaveLength(1);
    expect(humanPlan).toHaveBeenLastCalledWith(expect.anything(), '采三条', '数量：7');
    expect(f.p.状态.status.name).toBe('收集');
    expect(f.p.备注.rich_text).toHaveLength(2);
  });
  it('自动策略只对新建且已停止编辑的空白页生效', async () => {
    humanPlan.mockReturnValue({ ...plan, mode: 'auto' });
    const f = fixture();
    await f.run();
    expect(f.p.状态.status.name).toBe('委派');
    for (const mutate of [
      f => { f.page.last_edited_time = new Date(now - 5000).toISOString(); },
      f => f.p.备注.rich_text.push(text('[workflow:sample]')),
      f => f.blocks.push({ type: 'image' }),
      f => f.blocks.push({ type: 'paragraph', paragraph: { rich_text: [text(plan.form)] } }),
      f => { f.p.设备 = { relation: [{ id: 'unknown' }] }; },
      () => humanPlan.mockReturnValue({ ...plan, mode: 'auto', ready: false, message: '请填写数量' }),
    ]) {
      const draft = fixture();
      mutate(draft);
      await draft.run();
      expect(draft.p.状态.status.name).toBe('收集');
    }
  });
  it('拒绝旧页、其他库、已认领或已归档的候选', async () => {
    for (const mutate of [
      f => { f.page.created_time = '2026-12-09T00:00:00Z'; },
      f => { f.page.parent.database_id = 'wrong'; },
      f => f.p.OpenClaw任务号.rich_text.push(text('已接单')),
      f => { f.p.归档.checkbox = true; },
      f => { f.page.in_trash = true; },
    ]) {
      const f = fixture();
      mutate(f);
      await f.run();
      expect(f.notionReq).toHaveBeenCalledTimes(1);
    }
  });
  it('匹配失败提示修正标题，修正后只生成草稿', async () => {
    humanPlan.mockImplementationOnce(() => { throw Error('internal details'); });
    const f = fixture();
    await f.run();
    expect(JSON.stringify(f.p.OpenClaw结果)).toContain('名称');
    expect(JSON.stringify(f.p.OpenClaw结果)).not.toContain('internal');
    f.p.名称.title = [text('修改后的名称')];
    humanPlan.mockReturnValue({ ...plan, mode: 'auto' });
    await f.run();
    expect(f.blocks).toHaveLength(1);
    expect(f.p.状态.status.name).toBe('收集');
  });
});

it('读取草稿后有人修改备注或正文，放弃写入和自动委派', async () => {
  for (const touch of [
    f => f.p.备注.rich_text.push(text('保留')),
    f => f.blocks.push({ type: 'image' }),
  ]) {
    const f = fixture();
    humanPlan.mockImplementationOnce(() => {
      touch(f);
      return { ...plan, mode: 'auto' };
    });
    await f.run();
    expect(f.notionReq.mock.calls.some(call => call[2] === 'PATCH')).toBe(false);
  }
});

it('追加成功但回执缺失，下一轮保留正文且不自动委派', async () => {
  const f = fixture();
  humanPlan.mockReturnValue({ ...plan, mode: 'auto' });
  const original = f.notionReq.getMockImplementation();
  f.notionReq.mockImplementation(async (...args) => {
    const result = await original(...args);
    if (args[1].startsWith('/blocks/') && args[2] === 'PATCH') throw Error('timeout');
    return result;
  });
  expect(await f.run()).toMatchObject({ errors: 1 });
  await f.run();
  expect(f.p.状态.status.name).toBe('收集');
  expect(f.blocks).toHaveLength(1);
  expect(JSON.stringify(f.p.备注)).toContain('[workflow:sample]');
});

it('自动策略从不追派历史草稿', async () => {
  humanPlan.mockReturnValue({ ...plan, mode: 'auto' });
  const f = fixture();
  sourceFor.mockReturnValue({ tenant_id: 'abc', since: '2026-12-01T00:00:00Z' });
  f.page.created_time = '2026-12-05T00:00:00Z';
  await f.run();
  expect(f.p.状态.status.name).toBe('收集');
});

it('没有可填参数的已注册流程也可按自动策略处理', async () => {
  humanPlan.mockReturnValue({ ...plan, form: '', mode: 'auto' });
  const f = fixture();
  await f.run();
  expect(f.p.状态.status.name).toBe('委派');
  expect(f.blocks).toHaveLength(0);
});

it('接入后的同步入口只在收集完成后调用原委派同步', async () => {
  const { runGtdSyncOnce, GTD_DB_ID } = await import('../notion-gtd-sync.js');
  const f = fixture();
  const edited = new Date(Date.now() - 4 * 60000).toISOString();
  f.page.last_edited_time = f.page.created_time = edited;
  f.page.parent.database_id = GTD_DB_ID;
  sourceFor.mockReturnValue({ tenant_id: 'abc', since: edited });
  humanPlan.mockReturnValue({ ...plan, mode: 'auto' });
  const syncZhToEn = vi.fn(() => f.p.状态.status.name);
  const result = await runGtdSyncOnce(null, {
    token: 't', env: { CECELIA_ENTERPRISE_INTAKE: '[]' }, notionReq: f.notionReq, syncZhToEn,
    pullMarked: vi.fn(), applyOwnerStops: vi.fn(), pushQiumiStatus: vi.fn(),
  });
  expect(result.drafts).toMatchObject({ delegated: 1 });
  expect(result.zhToEn).toBe('委派');
  expect(syncZhToEn).toHaveBeenCalledOnce();
});

it('真实策略和中文表单从标题取值，编辑后重新解析，确认态不触发', async () => {
  const actual = await vi.importActual('./enterprise-intake.js');
  const workflow = {
    key: 'search', phrases: ['找视频'], workflow_id: '00000000-0000-4000-8000-000000000001',
    release_id: '00000000-0000-4000-8000-000000000002',
    fields: [{ path: 'count', label: '数量', type: 'integer', required: true, min: 1 }],
  };
  const config = {
    source_database_id: databaseId, source_tenant_id: 'abc', tenant_id: 'abc', since, workflows: [workflow],
  };
  const source = actual.sourceFor(databaseId, 'abc', { CECELIA_ENTERPRISE_INTAKE: JSON.stringify([config]) });
  sourceFor.mockReturnValue(source);
  humanPlan.mockImplementation(actual.humanPlan);
  const f = fixture();
  f.p.名称.title = [text('找视频，数量：20')];
  await f.run();
  const field = f.blocks[0].paragraph.rich_text[0].text;
  expect(field.content).toContain('数量：20');
  field.content = field.content.replace('数量：20', '数量：7');
  f.page.last_edited_time = '2026-12-10T00:01:00Z';
  await f.run();
  expect(humanPlan.mock.results.at(-1).value.input).toEqual({ count: 7 });
  expect(f.p.状态.status.name).toBe('收集');
});
