import { expect, it, vi } from 'vitest';
import { runGraph } from './graph.js';

const schema = { type: 'object', properties: { flag: { type: 'boolean' } }, required: ['flag'], additionalProperties: false };
function step(key, needs = [], options = {}) {
  return { key, needs, action: 'read', input_schema: schema, output_schema: schema,
    sources: { flag: needs.length ? '$activity.' + needs[0] + '.flag' : '$input.flag' }, ...options };
}
function run(activities, ends, overrides = {}) {
  return runGraph({ activities, ends, input: { flag: true } }, {
    execute: async ({key}, args) => ({ref: key, output: args}),
    verify: async ({key}, phase) => ({ref: key + '/' + phase, status: 'PASS'}),
    record: async () => {},
    ...overrides,
  });
}

it('上游交件记账后两个分支同时进入，汇合只执行一次', async () => {
  const left = Promise.withResolvers(), right = Promise.withResolvers();
  const calls = [], recorded = [];
  const result = await run([step('join',['left','right']),step('right',['root']),step('root'),step('left',['root'])], ['join'], {
    async execute({key}, args) {
      calls.push([key, [...recorded].sort()]);
      if (key === 'left') { left.resolve(); await right.promise; }
      if (key === 'right') { right.resolve(); await left.promise; }
      return {ref: key, output: key === 'root' ? {flag:false} : args};
    },
    async record({key}) { await Promise.resolve(); recorded.push(key); },
  });
  expect(result.verdict).toBe('PASS');
  expect(result.results[0].output).toEqual({flag:false});
  expect(calls).toHaveLength(4);
  expect(calls).toEqual(expect.arrayContaining([['root',[]],['left',['root']],['right',['root']],['join',['left','right','root']]]));
});

it.each(['write','cost'])('核验通过仍不执行 %s', async action => {
  const execute = vi.fn();
  const {results,verdict} = await run([step('a',[],{action})], ['a'], {execute});
  expect(verdict).toBe('STOP');
  expect(results[0]).toMatchObject({status:'BLOCKED',refs:['a/'+action]});
  expect(execute).not.toHaveBeenCalled();
});

it('关键步骤事前缺证会阻断，普通活动只验终点', async () => {
  const execute = vi.fn(async ({key},output) => ({ref:key,output}));
  const verify = vi.fn(async (_,phase) => phase === 'before' ? {status:'PASS'} : {status:'PASS',ref:'observed'});
  const result = await run([step('a',[],{critical:true}),step('b',['a']),step('c')], ['b','c'], {execute,verify});
  expect(result.verdict).toBe('PARTIAL');
  expect(result.results.map(r=>r.status)).toEqual(['UNKNOWN','BLOCKED','PASS']);
  expect(verify.mock.calls.map(c=>c[1]).sort()).toEqual(['before','end']);
  expect(execute.mock.calls.map(c=>c[0].key)).toEqual(['c']);
});

it.each([
  [{record:async () => {throw Error();}},'UNKNOWN'],
  [{verify:async () => ({status:'PASS',ref:'a'})},'UNKNOWN'],
  [{verify:async () => ({status:'FAIL',ref:'different'})},'FAIL'],
])('记账失败、原件复用或核验不符均不重发', async (overrides,status) => {
  const execute = vi.fn(async ({key},output) => ({ref:key,output}));
  const result = await run([step('a'),step('b',['a'])],['a','b'],{execute,...overrides});
  expect(result.results[0].status).toBe(status);
  expect(result.verdict).toBe('STOP');
  expect(execute).toHaveBeenCalledTimes(1);
});

it('条件不成立传播至后续步骤', async () => {
  const execute = vi.fn();
  const result = await run([step('a',[],{when:{path:'$input.flag',equals:false}}),step('b',['a'])],['b'],{execute});
  expect(result.verdict).toBe('SKIP');
  expect(result.summary.SKIP).toBe(2);
  expect(execute).not.toHaveBeenCalled();
});

it('校验数组元素和枚举，拒绝额外输出字段', async () => {
  const output_schema = {...schema,properties:{flag:{type:'array',items:{type:'integer',enum:[1]}}}};
  const result = await run(['a','b','c','d'].map(k=>step(k,[],{output_schema})),['a','b','c','d'],{
    execute:async ({key}) => ({ref:key,output:{a:{flag:[1]},b:{flag:[2]},c:{flag:[1],other:true},d:{flag:[Infinity]}}[key]}),
  });
  expect(result.results.map(r=>r.status)).toEqual(['PASS','FAIL','FAIL','FAIL']);
});

it.each([
  [[step('b',['c']),step('c',['b'])]],
  [[step('b',['unknown'])]],
  [[step('b'),step('b')]],
  [[step('b',[],{sources:{flag:'$activity.a.flag'}})]],
  [[step('b'),step('orphan')]],
])('无效依赖图在任何执行前被拒绝', async others => {
  const execute = vi.fn();
  await expect(run([step('a'),...others], ['a','b'], {execute})).rejects.toMatchObject({status:422});
  expect(execute).not.toHaveBeenCalled();
});
