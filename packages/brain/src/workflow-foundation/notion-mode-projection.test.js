import { it, expect, vi } from 'vitest';
import { modeLines, createModeProjection } from './notion-mode-projection.js';

it('仅呈现本次冻结的执行方式，不猜历史身份、不输出路径', () => {
  expect(modeLines({ execution_mode:'auto', resolved_auth_mode:'subscription', home:'/private' })).toEqual(['执行方式：自动 → 订阅']);
  expect(modeLines({ execution_mode:'api-only', resolved_auth_mode:'api-only' })).toEqual(['执行方式：API → API']);
  expect(modeLines({ execution_mode:'auto', resolved_auth_mode:'/private' })).toEqual([]);
  expect(modeLines()).toEqual([]);
});

it('按来源补列，中文表不可写不阻塞英文表，失败只重试本表', async () => {
  const run = createModeProjection();
  const ensure = vi.fn().mockRejectedValueOnce(Error('unavailable'));
  const args = { sources:[['zh','执行方式',['自动','订阅','API']],['en','Execution Mode',['Auto','Subscription','API']],['other','不写',[]]],
    ensure, enabled:db => db !== 'other', onError:vi.fn() };
  await run({ ...args, now:1 });
  expect(ensure).toHaveBeenCalledTimes(2);
  expect(args.onError).toHaveBeenCalledWith('执行方式');
  expect(ensure.mock.calls[0][1].执行方式.select.options.map(o=>o.name)).toEqual(['自动','订阅','API']);
  await run({ ...args, now:60002 });
  expect(ensure.mock.calls.map(([db])=>db)).toEqual(['zh','en','zh']);
});
