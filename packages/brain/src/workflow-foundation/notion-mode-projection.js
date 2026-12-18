// 补列和任务派发各自独立。只对登记了原生 Workflow 的来源补列，不改已有选项。
export function createModeProjection() {
  const checked = new Map();
  return async function ensureModes({ sources, enabled, ensure, onError, now = Date.now() }) {
    for (const [db, column, names] of sources) {
      const key = db + '/' + column;
      if (now < (checked.get(key) ?? 0)) continue;
      try {
        if (!enabled(db)) continue;
        await ensure(db, { [column]: { select: { options: names.map(name => ({ name })) } } });
        checked.set(key, now + 600000);
      } catch {
        checked.set(key, now + 60000);
        await onError(column);
      }
    }
  };
}

// 只报告冻结的路由，不能据此断言已扣费或实际消耗。
export function modeLines(context) {
  const requested = new Map([['auto', '自动'], ['subscription', '订阅'], ['api-only', 'API']]);
  const resolved = context?.resolved_auth_mode;
  if (!requested.has(context?.execution_mode) || !['subscription', 'api-only'].includes(resolved)) return [];
  return [`执行方式：${requested.get(context.execution_mode)} → ${requested.get(resolved)}`];
}
