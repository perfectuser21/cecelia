import pg from 'pg';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { pushProjectRoots } from '../../notion-relay-projection.js';

let db;
beforeEach(async () => {
  db = new pg.Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: process.env.DB_NAME || 'cecelia_test',
  });
  await db.connect();
  await db.query(`
    SET search_path = pg_temp;
    CREATE TEMP TABLE projects AS
      SELECT md5(i::text)::uuid id, '项目'||i name, CASE WHEN i=117 THEN 'archived' ELSE 'active' END status,
        now() updated_at, '{}'::jsonb notion_props, '{}'::jsonb metadata, '{}'::jsonb custom_props,
        null::date end_date, '知情' ai_tier FROM generate_series(1,117) i;
    CREATE TEMP TABLE tasks AS
      SELECT id, id project_id, name title, 'completed' status, 'dev' task_type, 1 sequence_no,
        now() completed_at, now() updated_at, now() created_at, '{}'::jsonb result FROM projects;
    CREATE TEMP TABLE decisions(id uuid, topic text, decision text, priority text,
      created_at timestamptz, status text, trigger text, context jsonb);
  `);
});
afterEach(async () => db.end());

function failBodyWrite(notionReq) {
  const request = notionReq.getMockImplementation();
  notionReq.mockImplementation((...args) => {
    if (args[2] === 'PATCH' && args[1].startsWith('/blocks/')) throw Error('429');
    return request(...args);
  });
  return () => notionReq.mockImplementation(request);
}

function mirror() {
  const pages = new Map();
  let serial = 0;
  const block = value => ({ ...value, id: 'block-' + ++serial });
  const notionReq = vi.fn(async (_, path, method, body) => {
    if (path.endsWith('/query')) return { results: [] };
    if (path === '/pages') {
      const id = body.properties.Name.title[0].text.content;
      pages.set(id, { id, properties: body.properties, blocks: body.children.map(block) });
      return { id };
    }
    const [, kind, id] = path.split('/');
    const page = pages.get(id);
    if (kind === 'pages') {
      if (method === 'PATCH') Object.assign(page.properties, body.properties);
      return page;
    }
    if (method === 'PATCH') {
      page.blocks.unshift(...body.children.map(block));
      return {};
    }
    if (page) return { results: page.blocks, has_more: false };
    for (const p of pages.values()) {
      const index = p.blocks.findIndex(b => b.id === id);
      if (index < 0) continue;
      if (method === 'GET') return { results: p.blocks[index].toggle.children, has_more: false };
      if (method === 'DELETE') return p.blocks.splice(index, 1);
    }
    throw Error(path);
  });
  const sync = (query = db.query.bind(db)) => pushProjectRoots({ query }, 'isolated', { notionReq });
  const progress = id => pages.get(id).properties['AI 进展'].rich_text[0].text.content;
  const content = id => JSON.stringify(pages.get(id).blocks[0].toggle.children);
  return { pages, notionReq, sync, progress, content };
}

it('117 个项目含归档全量建页，下一轮最多四次查询且无远程调用', async () => {
  const { pages, sync, notionReq, progress } = mirror();
  expect(await sync()).toEqual({ pushed: 117, failed: 0, skipped: 0 });
  expect(pages.size).toBe(117);
  expect(progress('项目117')).toBe('1/1 棒完成');
  notionReq.mockClear();
  const query = vi.fn(db.query.bind(db));
  expect(await sync(query)).toEqual({ pushed: 0, failed: 0, skipped: 117 });
  expect(notionReq).not.toHaveBeenCalled();
  expect(query.mock.calls.length).toBeLessThanOrEqual(4);
});

it('移组同步两端，删除、交接和待拍板变化不依赖项目更新时间', async () => {
  const { sync, progress, content } = mirror();
  expect((await sync()).pushed).toBe(117);
  await db.query("UPDATE tasks SET project_id=md5('2')::uuid, sequence_no=2 WHERE title='项目1'");
  expect((await sync()).pushed).toBe(2);
  expect(progress('项目1')).toBe('尚无子任务');
  expect(progress('项目2')).toBe('2/2 棒完成');
  await db.query("DELETE FROM tasks WHERE title='项目1'");
  expect((await sync()).pushed).toBe(1);
  expect(content('项目2')).not.toContain('项目1');
  expect(progress('项目2')).toBe('1/1 棒完成');
  await db.query(`INSERT INTO decisions SELECT id, name||'-决策'||i, '', 'P1', now()+i*interval '1 hour',
    'pending','handoff',jsonb_build_object('project_id',id) FROM projects,generate_series(1,21)i
    WHERE name IN ('项目1','项目2')`);
  expect((await sync()).pushed).toBe(2);
  for (const id of ['项目1','项目2']) {
    expect(progress(id)).toContain('待拍板 20');
    expect(content(id)).toContain(id+'-决策21');
    expect(content(id)).not.toContain(id+'-决策11');
  }
  await db.query("UPDATE decisions SET status='resolved' WHERE id=md5('1')::uuid");
  expect((await sync()).pushed).toBe(1);
  expect(progress('项目1')).toBe('尚无子任务');
  await db.query(`UPDATE tasks SET result='{"handoff_log":[{"at":"2026","done":["已核对"]}]}' WHERE title='项目2'`);
  expect((await sync()).pushed).toBe(1);
  expect(progress('项目2')).toContain('已核对');
  expect(content('项目2')).toContain('已核对');
});

it('正文失败后跨轮补偿，保留人工备注和人工区块', async () => {
  const { sync, pages, notionReq, content } = mirror();
  expect((await sync()).pushed).toBe(117);
  const page = pages.get('项目1');
  const human = { id: 'human', type: 'paragraph', paragraph: { rich_text: [] } };
  page.blocks.push(human);
  page.properties.Remark.rich_text = [{ text: { content: '人工备注' } }];
  await db.query("UPDATE tasks SET title='新任务' WHERE title='项目1'");
  const restore = failBodyWrite(notionReq);
  expect(await sync()).toEqual({ failed: 1, skipped: 116, pushed: 0 });
  expect(content('项目1')).not.toContain('新任务');
  restore();
  expect(await sync()).toEqual({ failed: 0, skipped: 116, pushed: 1 });
  expect(content('项目1')).toContain('新任务');
  expect(page.blocks).toHaveLength(2);
  expect(page.blocks[1]).toEqual(human);
  expect(page.properties.Remark.rich_text[0].text.content).toBe('人工备注');
  expect((await db.query("SELECT custom_props FROM projects WHERE name='项目1'")).rows[0].custom_props.remark).toBe('人工备注');
  expect((await sync()).skipped).toBe(117);
});

it('属性已成功而正文失败，即使来源回到旧摘要也要修复远端', async () => {
  const { sync, progress, notionReq } = mirror();
  expect((await sync()).pushed).toBe(117);
  await db.query("UPDATE tasks SET status='blocked' WHERE title='项目1'");
  const restore = failBodyWrite(notionReq);
  expect((await sync()).failed).toBe(1);
  expect(progress('项目1')).toBe('0/1 棒完成');
  await db.query("UPDATE tasks SET status='completed' WHERE title='项目1'");
  restore();
  expect((await sync()).pushed).toBe(1);
  expect(progress('项目1')).toBe('1/1 棒完成');
  expect((await sync()).skipped).toBe(117);
});

it('异常交接只阻断受影响的项目，修复后补推', async () => {
  const { sync, content } = mirror();
  expect((await sync()).pushed).toBe(117);
  await db.query(`UPDATE tasks SET result='{"handoff_log":{}}', title='待修' WHERE title='项目1';
    UPDATE tasks SET title='正常更新' WHERE title='项目2'`);
  expect(await sync()).toEqual({ failed: 1, pushed: 1, skipped: 115 });
  expect(content('项目1')).not.toContain('待修');
  expect(content('项目2')).toContain('正常更新');
  await db.query("UPDATE tasks SET result='{}' WHERE title='待修'");
  expect((await sync()).pushed).toBe(1);
  expect(content('项目1')).toContain('待修');
});
