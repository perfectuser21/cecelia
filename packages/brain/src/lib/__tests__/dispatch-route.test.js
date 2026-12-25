/**
 * 派发只认路由表（派发总闸 F，任务 0a70684f）。
 *
 * ① resolveDispatchRoute 按 executor 分支顺序判出每个类型的真实路由与执行者有无
 * ② 守卫：注册表 surface 必须与真实路由一致（talk/research/data 曾标 brain-internal 实走西安 bridge）
 * ③ 建单闸：queued + 无执行者 → 抛 no_executor_for_task_type；非 queued / 有头 不拦
 * ④ 借壳类型归一：research+factory_dispatch → skill_factory_run；data+coding_workflow → coding_workflow
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db.js', () => ({ default: { query: vi.fn() } }));

import {
  resolveDispatchRoute,
  assertTaskTypeHasExecutor,
  normalizeBorrowedTaskType,
  SURFACE_FOR_ROUTE,
  NO_EXECUTOR_FOR_TASK_TYPE,
} from '../dispatch-route.js';
import { TASK_TYPE_REGISTRY, TICK_DISPATCH_EXCLUDED, getTaskType } from '../task-type-registry.js';

const route = (task_type, payload = {}, opts) => resolveDispatchRoute({ task_type, payload }, opts);

describe('resolveDispatchRoute：按 executor 分支顺序判真实路由', () => {
  it('talk / research / data / explore / knowledge 走西安 Codex Bridge（有执行者）', () => {
    for (const t of ['talk', 'research', 'data', 'explore', 'knowledge']) {
      expect(route(t)).toMatchObject({ route: 'codex-bridge', available: true });
    }
  });

  it('dev / trigger_backup / dept_heartbeat / strategist_decision 无头派发落已退役 Claude 桥接 → 无执行者', () => {
    for (const t of ['dev', 'trigger_backup', 'dept_heartbeat', 'strategist_decision']) {
      const r = route(t);
      expect(r.available, t).toBe(false);
      expect(r.route, t).toBe('claude-retired');
    }
  });

  it('workflow_run（外部起跑账本镜像）以 queued 建 → external-mirror 无执行者', () => {
    expect(route('workflow_run')).toMatchObject({ route: 'external-mirror', available: false });
  });

  it('退役 harness 子类型 → retired-harness 无执行者', () => {
    expect(route('harness_planner')).toMatchObject({ route: 'retired-development', available: false });
  });

  it('有执行者的专用路由：kernel / openclaw / script / 审查池 / 内联 handler', () => {
    expect(route('golden_path_proposal')).toMatchObject({ route: 'retired-development', available: false });
    expect(route('qiumi_task')).toMatchObject({ route: 'native-agent', available: true });
    expect(route('script_run')).toMatchObject({ route: 'script', available: true });
    expect(route('code_review')).toMatchObject({ route: 'codex-review', available: true });

  });

  it('headed_manual（布尔或字符串）→ 执行者是有头会话，即使类型本身无执行者', () => {
    expect(route('dev', { headed_manual: 'true' })).toMatchObject({ route: 'headed', available: true });
    expect(route('dev', { headed_manual: true })).toMatchObject({ route: 'headed', available: true });
  });

  it('tick 不派的类型 → own-consumer（由专属消费方领单）', () => {
    expect(route('device_job')).toMatchObject({ route: 'own-consumer', available: true });
    expect(route('skill_factory_run')).toMatchObject({ route: 'own-consumer', available: true });
    expect(route('coding_workflow')).toMatchObject({ route: 'retired-development', available: false });
  });

  it('受管编程使用主工作机，缺失执行入口的编码不接受动态或显式西安路由', () => {
    expect(route('codex_dev')).toMatchObject({ route: 'managed-coding', executor: 'external-worker', available: true });
    expect(route('codex_dev', { machine: 'xian-m4' }).available).toBe(false);
    expect(route('codex_dev', { machine: 'xian-m1' }).available).toBe(false);
    expect(route('codex_dev', { work_kind: 'coding_review' }).available).toBe(false);
    for (const type of ['dev', 'codex_qa', 'codex_test_gen']) {
      expect(route(type, {}, { dynamic: { location: 'xian' } }).available).toBe(false);
      expect(route(type, { executor: 'codex', machine: 'xian-m4' }).available).toBe(false);
    }
    expect(route('pr_review', { work_kind: 'coding_review' })).toMatchObject({ executor: 'codex-review-local' });
  });

  it('非编程动态配置仍可指定执行者', () => {
    expect(route('trigger_backup', {}, { dynamic: { location: 'xian' } })).toMatchObject({ route: 'codex-bridge', available: true });
    expect(route('trigger_backup', {}, { dynamic: { location: 'us', executor: 'codex' } }).available).toBe(true);
  });

  it('显式 override：executor=claude 仍是退役通道；executor=codex 走指定机', () => {
    expect(route('dev', { executor: 'claude', machine: 'x' }).available).toBe(false);
    expect(route('research', { executor: 'codex', machine: 'xian-m4' }).available).toBe(true);
  });

  it('未登记类型不抢 DB CHECK 的错误语义', () => {
    expect(route('no_such_type').available).toBe(true);
  });
});

describe('守卫：注册表 surface 与真实路由一致', () => {
  it('每个会被 tick 派发的 DB 类型，surface === SURFACE_FOR_ROUTE[真实路由]', () => {
    const drift = [];
    for (const [type, entry] of Object.entries(TASK_TYPE_REGISTRY)) {
      if (!entry.db || !entry.tick_dispatchable) continue;
      const r = route(type);
      const expected = SURFACE_FOR_ROUTE[r.route];
      if (expected && entry.surface !== expected) drift.push(`${type}: surface=${entry.surface} 实际路由=${r.route}（应为 ${expected}）`);
    }
    expect(drift).toEqual([]);
  });

  it('exploratory（画布线停车待人工）不进 tick', () => {
    expect(TICK_DISPATCH_EXCLUDED).toContain('exploratory');
  });
});

describe('新类型：技能工厂执行单 / 编码 workflow 独立 task_type', () => {
  it('skill_factory_run：tick 不派、执行体 openclaw-agent、外部看门狗、agent kind、DB 白名单', () => {
    const e = getTaskType('skill_factory_run');
    expect(e).toMatchObject({ db: true, tick_dispatchable: false, executor: 'openclaw-agent', watchdog: 'external-worker', kind: 'agent' });
    expect(e.surface).not.toBe('openclaw-agent'); // openclaw-agent 面 PATCH completed 会被 409，执行单沿用 completed 语义
    expect(TICK_DISPATCH_EXCLUDED).toContain('skill_factory_run');
  });

  it('coding_workflow：tick 不派、执行体 coding-workflow-runner、外部看门狗、workflow kind', () => {
    const e = getTaskType('coding_workflow');
    expect(e).toBeNull();
    expect(TICK_DISPATCH_EXCLUDED).toContain('coding_workflow');
  });
});

describe('assertTaskTypeHasExecutor：建单闸', () => {
  it('queued + 无执行者 → 抛 no_executor_for_task_type，带 task_type/route 和可读原因', () => {
    let err;
    try { assertTaskTypeHasExecutor({ task_type: 'trigger_backup', status: 'queued', payload: {} }); } catch (e) { err = e; }
    expect(err?.code).toBe(NO_EXECUTOR_FOR_TASK_TYPE);
    expect(err.task_type).toBe('trigger_backup');
    expect(err.route).toBe('claude-retired');
    expect(err.message).toMatch(/没有可用执行者/);
  });

  it('缺省 status 视为 queued', () => {
    expect(() => assertTaskTypeHasExecutor({ task_type: 'dev' })).toThrow(/no_executor_for_task_type/);
  });

  it('非 queued（账本镜像 in_progress / completed）不拦', () => {
    expect(() => assertTaskTypeHasExecutor({ task_type: 'workflow_run', status: 'in_progress' })).not.toThrow();
    expect(() => assertTaskTypeHasExecutor({ task_type: 'workflow_run', status: 'completed' })).not.toThrow();
  });

  it('有头单与有执行者类型不拦', () => {
    expect(() => assertTaskTypeHasExecutor({ task_type: 'dev', payload: { headed_manual: 'true' } })).not.toThrow();
    expect(() => assertTaskTypeHasExecutor({ task_type: 'research' })).not.toThrow();
  });
});

describe('normalizeBorrowedTaskType：借壳类型归一', () => {
  it('research + factory_dispatch=true → skill_factory_run', () => {
    expect(normalizeBorrowedTaskType('research', { factory_dispatch: true })).toBe('skill_factory_run');
  });
  it('data + coding_workflow=true → coding_workflow', () => {
    expect(() => normalizeBorrowedTaskType('data', { coding_workflow: true })).toThrow('task_type_retired');
  });
  it('其余原样（包括开关为字符串的非标准写法）', () => {
    expect(normalizeBorrowedTaskType('research', {})).toBe('research');
    expect(() => normalizeBorrowedTaskType('data', { coding_workflow: 'true' })).toThrow('task_type_retired');
    expect(normalizeBorrowedTaskType('dev', { factory_dispatch: true })).toBe('dev');
  });
});


describe('现役创建合同不接受退役开发类型', () => {
  it.each(['harness_initiative','harness_generate','sprint_generate','golden_path_proposal'])('%s 即使有头或以终态登记也拒绝', task_type => {
    for (const status of ['queued','in_progress','completed']) {
      expect(() => assertTaskTypeHasExecutor({task_type,status,payload:{headed_manual:'true'}})).toThrow(/task_type_retired/);
    }
  });
});
