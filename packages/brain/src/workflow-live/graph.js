import { isDeepStrictEqual as equal } from 'node:util';

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const unique = list => Array.isArray(list) && new Set(list).size === list.length;
const types = new Set(['null', 'boolean', 'number', 'integer', 'string', 'array']);

function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { status: 422 });
}

function fieldValidator(schema, depth = 0) {
  check(depth < 16 && object(schema) && Object.keys(schema).every(k =>
    ['type', 'description', 'items', 'enum'].includes(k)), '字段约束不支持');
  const allowed = [schema.type].flat();
  check(allowed.length && allowed.every(t => types.has(t))
    && (schema.enum === undefined || Array.isArray(schema.enum) && schema.enum.length), '字段类型或枚举无效');
  const item = allowed.includes('array') && fieldValidator(schema.items, depth + 1);
  return value => allowed.some(type => {
    if (type === 'array') return Array.isArray(value) && value.every(item);
    if (type === 'null') return value === null;
    if (type === 'integer') return Number.isSafeInteger(value);
    if (type === 'number') return Number.isFinite(value);
    return typeof value === type;
  }) && (!schema.enum || schema.enum.some(v => equal(v, value)));
}

export function contract(schema) {
  check(schema?.type === 'object' && object(schema.properties) && schema.additionalProperties === false
    && unique(schema.required) && schema.required.length > 0
    && equal([...schema.required].sort(), Object.keys(schema.properties).sort()), '须列出全部必填字段');
  const fields = schema.required.map(k => {
    check(/^[a-zA-Z_]\w*$/.test(k) && !['__proto__', 'prototype', 'constructor'].includes(k), '字段名无效');
    return [k, fieldValidator(schema.properties[k])];
  });
  return value => object(value) && Object.keys(value).length === fields.length
    && fields.every(([k, valid]) => Object.hasOwn(value, k) && valid(value[k]));
}

export function prepareGraph(activities, ends, input) {
  check(object(input) && Array.isArray(activities) && activities.length <= 100
    && unique(ends) && ends.length, '工作流或终点无效');
  const nodes = new Map();
  for (const activity of activities) {
    const { key, needs, action, critical, input_schema, output_schema, sources } = activity ?? {};
    check(typeof key === 'string' && /^[a-z][a-z0-9_.-]{0,99}$/.test(key) && !nodes.has(key)
      && unique(needs) && ['read', 'cost', 'write'].includes(action)
      && (critical === undefined || typeof critical === 'boolean') && object(sources), '活动声明无效');
    nodes.set(key, { activity, accepts: contract(input_schema), produces: contract(output_schema) });
    check(equal(Object.keys(sources).sort(), [...input_schema.required].sort()), '输入接线不完整');
  }

  const ordered = new Map();
  const visiting = new Set();
  function visit(key) {
    if (ordered.has(key)) return;
    check(nodes.has(key) && !visiting.has(key), '未知活动或循环依赖');
    visiting.add(key);
    const node = nodes.get(key);
    const { needs, sources, when } = node.activity;
    const paths = new Set(Object.keys(input).map(k => '$input.' + k));
    for (const parent of needs) {
      visit(parent);
      for (const k of nodes.get(parent).activity.output_schema.required) paths.add('$activity.' + parent + '.' + k);
    }
    check(Object.values(sources).every(path => paths.has(path)), '来源须为原单或直接上游');
    check(when === undefined || paths.has(when?.path) && typeof when.equals === 'boolean', '条件无效');
    visiting.delete(key);
    ordered.set(key, node);
  }
  ends.forEach(visit);
  check(ordered.size === nodes.size, '未覆盖全部分支');
  return ordered;
}

export async function runGraph(plan, { execute, verify, record }) {
  const { activities, ends, input } = structuredClone(plan ?? {});
  const ordered = prepareGraph(activities, ends, input);
  const jobs = new Map();
  const originals = new Set();

  async function run({ activity, accepts, produces }) {
    const { key, needs, action, when, sources, critical } = activity;
    const parents = await Promise.all(needs.map(k => jobs.get(k)));
    const started_at = new Date().toISOString();
    const refs = [];
    function keep(ref) {
      if (typeof ref !== 'string' || !ref.trim() || ref !== ref.trim() || originals.has(ref)) return false;
      originals.add(ref);
      refs.push(ref);
      return true;
    }
    async function inspect(phase, value) {
      const receipt = await verify(structuredClone(activity), phase, structuredClone(value));
      if (!keep(receipt?.ref)) return { status: 'UNKNOWN', reason: '独立核验缺证' };
      if (receipt.status === 'FAIL') return { status: 'FAIL', reason: '核验不符' };
      if (receipt.status !== 'PASS') return { status: 'UNKNOWN', reason: '核验未确认' };
    }
    async function perform() {
      if (parents.some(p => !['PASS', 'SKIP'].includes(p.status))) return { status: 'BLOCKED', reason: '上游未通过' };
      if (parents.some(p => p.status === 'SKIP')) return { status: 'SKIP', reason: '上游条件不符' };
      const values = new Map(Object.entries(input).map(([k,v]) => ['$input.' + k, v]));
      for (const parent of parents) {
        for (const [k,v] of Object.entries(parent.output)) values.set('$activity.' + parent.key + '.' + k, v);
      }
      if (when) {
        const flag = values.get(when.path);
        if (typeof flag !== 'boolean') return { status: 'FAIL', reason: '条件须为布尔值' };
        if (flag !== when.equals) return { status: 'SKIP', reason: '条件不符' };
      }
      const args = Object.fromEntries(Object.entries(sources).map(([k,path]) => [k,values.get(path)]));
      if (!accepts(args)) return { status: 'FAIL', reason: '输入不符合合同' };
      if (action !== 'read' || critical) {
        const issue = await inspect(action === 'read' ? 'before' : action, args);
        if (issue) return issue;
        if (action !== 'read') return { status: 'BLOCKED', reason: '未授权写入或付费' };
      }
      const delivery = structuredClone(await execute(structuredClone(activity), structuredClone(args)));
      if (!keep(delivery?.ref)) return { status: 'UNKNOWN', reason: '交件缺证或重复' };
      if (delivery.anomaly || !produces(delivery.output)) return { status: 'FAIL', reason: '交件异常' };
      if (ends.includes(key)) {
        const issue = await inspect('end', delivery.output);
        if (issue) return issue;
      }
      return { status: 'PASS', output: delivery.output };
    }
    const outcome = await perform().catch(() => ({ status: 'UNKNOWN', reason: '先查原件，禁止重发' }));
    const result = { key, refs, started_at, ended_at: new Date().toISOString(), ...outcome };
    try {
      await record(structuredClone(result));
      return result;
    } catch {
      return { key, refs, started_at, ended_at: result.ended_at, status: 'UNKNOWN', reason: '记账未确认' };
    }
  }

  for (const [key,node] of ordered) jobs.set(key, run(node));
  const results = await Promise.all(activities.map(a => jobs.get(a.key)));
  const summary = { PASS: 0, FAIL: 0, SKIP: 0, BLOCKED: 0, UNKNOWN: 0 };
  for (const result of results) summary[result.status]++;
  const complete = results.some(r => ends.includes(r.key) && r.status === 'PASS');
  const failed = summary.FAIL + summary.UNKNOWN + summary.BLOCKED;
  const verdict = complete ? (failed ? 'PARTIAL' : 'PASS') : failed ? 'STOP' : 'SKIP';
  return { verdict, results, summary };
}
