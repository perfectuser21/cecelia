import { expect, it, vi } from 'vitest';
import { projectTools } from '../src/director-projects.js';

const areaId = 'bc97d105-001a-4364-89a4-262aa294cbee';
const id = '3d002588-2dcc-45af-ad80-b41a65a904ed';
const row = { id, area_id: areaId, name: '实验项目', payload: 'private' };
const get = vi.fn();
const project = vi.fn();
const tools = projectTools({ areaId, get, project });
function call(name, args = {}) {
  const tool = tools[name];
  return tool.run(tool.inputSchema.parse(args));
}

it('仅返回指定部门并验证返回的身份', async () => {
  get.mockResolvedValueOnce({ id: areaId, name: '工程', payload: 'private' }).mockResolvedValueOnce(row);
  expect(await call('get_department')).toEqual({ id: areaId, name: '工程' });
  expect(get).toHaveBeenCalledWith('tasks/areas/' + areaId);
  await expect(call('get_department')).rejects.toThrow();
});

it('按原始节点翻页，排除子能力、层级未知和跨部门记录', async () => {
  const root = { ...row, parent_journey_id: null };
  get.mockResolvedValueOnce([{ ...row, parent_journey_id: id }, row, { ...root, area_id: id }, root]);
  expect(await call('list_value_streams', { limit: 3 })).toEqual({ value_streams: [], next_offset: 3 });
  get.mockResolvedValueOnce([root]);
  const page = await call('list_value_streams', { limit: 3, offset: 3 });
  expect(get).toHaveBeenCalledWith('value-streams?area_id=' + areaId + '&limit=4&offset=3');
  expect(page).toEqual({ value_streams: [{ id, name: row.name, area_id: areaId }], next_offset: null });
});

it('在分页前按部门和全名查重，不返回原始字段', async () => {
  get.mockResolvedValueOnce([{ ...row, name: row.name + 'A' }, { ...row, area_id: id }, row, row]);
  const page = await call('list_projects', { limit: 1, name: row.name });
  expect(page).toEqual({ projects: [{ id, name: row.name, area_id: areaId }], total: 2, next_offset: 1 });
  expect(get).toHaveBeenCalledWith('projects?area_id=' + areaId);
});

it('只保留简报白名单和有效的 Notion ID，不推断价值流', async () => {
  project.mockResolvedValueOnce({
    ...row, notion_props: { notion_id: id, private: true }, children_count: 4, completed_count: 1,
    brief: { goal: '验证', facts: ['事实'], changelog: ['private'],
      open_questions: [{ text: '待答' }, { text: '已答', closed_by_task: id }] },
  });
  expect(await call('get_project', { project_id: id })).toEqual({
    id, name: row.name, area_id: areaId, notion_id: id, children_count: 4, completed_count: 1,
    brief: { goal: '验证', facts: ['事实'], open_questions: ['待答'] },
  });
  project.mockResolvedValueOnce({ ...row, notion_props: { notion_id: 'private' } });
  expect((await call('get_project', { project_id: id })).notion_id).toBeNull();
  project.mockResolvedValueOnce({ ...row, area_id: id });
  await expect(call('get_project', { project_id: id })).rejects.toThrow();
});

it('拒绝越权输入、任意路径和超限分页', () => {
  expect(() => call('get_department', { area_id: id })).toThrow();
  expect(() => call('get_project', { project_id: '../tasks' })).toThrow();
  expect(() => call('list_projects', { limit: 51 })).toThrow();
  expect(() => call('list_value_streams', { offset: -1 })).toThrow();
});
