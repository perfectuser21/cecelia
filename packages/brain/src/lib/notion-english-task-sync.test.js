import { describe, expect, it, vi } from 'vitest';
import { pushEnglishTask, resultTextOf } from './notion-english-task-sync.js';

function notion(current = 'Delegated') {
  let block;
  const request = vi.fn(async (_token, path, method, body) => {
    if (path === '/pages/page-1' && method === 'GET') return { properties: { Status: { status: { name: current } } } };
    if (path === '/pages/page-1' && method === 'PATCH') return {};
    if (path === '/blocks/page-1/children' && method === 'PATCH') { block = { ...body.children[0], id: 'block-1' }; return {}; }
    if (path.startsWith('/blocks/page-1/children?')) return { results: block ? [block] : [], has_more: false };
    if (path.startsWith('/blocks/block-1/children?')) return { results: block.toggle.children, has_more: false };
    throw Error(`unexpected request: ${method} ${path}`);
  });
  return { request, block: () => block };
}
const task = (status, result) => ({ id: 'task-1', title: '测试任务', en_page_id: 'page-1', source: 'notion_agent_api_skill', status, result, notion_props: {} });
const content = f => JSON.stringify(f.block());

describe('英文源页 Agent API Skill 回执', () => {
  it('通过真实同步入口写入脱敏结果并映射完成状态', async () => {
    const f = notion();
    const t = task('completed', { agent_api_skill: { state: 'success', run_id: 'run-1', output_text: '结果 token=secret-value sk-example123456789' } });
    expect(await pushEnglishTask('fixture', t, f.request)).toBe('pushed');
    expect(content(f)).toContain('结果');
    expect(content(f)).not.toContain('secret-value');
    expect(content(f)).not.toContain('sk-example123456789');
    expect(f.request).toHaveBeenCalledWith('fixture', '/pages/page-1', 'PATCH', { properties: { Status: { status: { name: 'Done' } } } });
  });
  it.each([['failed', 'failed', 'Failed', 'agent_turn_failed', '执行失败'], ['blocked', 'uncertain', 'Blocked', 'agent_timeout', '执行结果待核查']])('保留 %s 状态和原因', async (status, state, expected, reason, label) => {
    const f = notion();
    await pushEnglishTask('fixture', task(status, { agent_api_skill: { state, reason, run_id: 'run-1' } }), f.request);
    expect(content(f)).toContain(label);
    expect(f.request).toHaveBeenCalledWith('fixture', '/pages/page-1', 'PATCH', { properties: { Status: { status: { name: expected } } } });
  });
  it.each([
    [{ reason: 'agent_skill_deadline_expired', message: 'secret-raw' }, '截止时间已过'],
    [{ reason: 'agent_skill_execution_unconfirmed', execution_unknown: false }, '执行准备失败'],
    [{ reason: 'agent_skill_execution_unconfirmed', execution_unknown: true }, '执行结果待核查'],
    [{ reason: 'agent_skill_lease_expired' }, '执行结果待核查'],
    [{ reason: 'secret-raw sk-example123456789' }, '阻塞原因未知'],
  ])('将真实受理行的阻塞原因安全写入源页', async (blocked_detail, label) => {
    const f = notion();
    await pushEnglishTask('fixture', { ...task('blocked', null), blocked_reason: 'needs_review', blocked_detail }, f.request);
    expect(content(f)).toContain(label);
    expect(content(f)).not.toContain('secret-raw');
    expect(content(f)).not.toContain('sk-example123456789');
  });
  it('人工暂停不误报为执行准备失败', async () => {
    const f = notion();
    await pushEnglishTask('fixture', { ...task('blocked', null), blocked_reason: 'owner_hold' }, f.request);
    expect(content(f)).not.toContain('执行准备失败');
    expect(content(f)).toContain('人工暂停');
  });
  it('未知执行错误不投射原始回执或错误信息', async () => {
    const f = notion();
    await pushEnglishTask('fixture', { ...task('blocked', { agent_api_skill: { reason: 'raw-secret', output_text: 'raw-secret' } }), blocked_detail: { reason: 'raw-secret' } }, f.request);
    expect(content(f)).toContain('阻塞原因未知');
    expect(content(f)).not.toContain('raw-secret');
  });
  it('长结果限长并提示运行记录', async () => {
    const f = notion();
    await pushEnglishTask('fixture', task('completed', { agent_api_skill: { state: 'success', output_text: '长'.repeat(3000) + '结尾' } }), f.request);
    expect(content(f)).toContain('运行记录');
    expect(content(f)).not.toContain('结尾');
    expect(content(f).length).toBeLessThan(4000);
  });
  it('其它任务保留原有结果优先级，不读取 Agent 字段', async () => {
    const f = notion();
    await pushEnglishTask('fixture', { ...task('completed', { standalone_receipt: { text: '原回执' }, agent_api_skill: { output_text: '不应显示' } }), source: 'other' }, f.request);
    expect(content(f)).toContain('原回执');
    expect(content(f)).not.toContain('不应显示');
    expect(resultTextOf({ text: '旧文本', summary: '旧摘要' })).toBe('旧文本');
  });
  it('人工状态不覆盖且不写机器块', async () => {
    const f = notion('Cancelled');
    expect(await pushEnglishTask('fixture', task('completed', { agent_api_skill: { output_text: '结果' } }), f.request)).toBe('human');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
});
