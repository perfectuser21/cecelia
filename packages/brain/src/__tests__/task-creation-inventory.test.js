import { describe, expect, it } from 'vitest';
import { readFile, readdir, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {
  TASK_CREATION_INVENTORY,
  TASK_CREATION_INVENTORY_VERSION,
} from '../task-creation-inventory.js';
import { ROUTER_VERSION } from '../work-router.js';

async function listProductionModules(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const modules = [];
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      modules.push(...await listProductionModules(absolute));
    } else if (entry.isFile() && entry.name.endsWith('.js') && !/\.(?:test|spec)\.js$/.test(entry.name)) {
      modules.push(absolute);
    }
  }
  return modules;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 动态 import 重命名后仍是相同的任务写入口；必须检测实际调用而不是仅出现导入。
function callsRoutedWriter(source) {
  if (/(?:createRoutedTask|createTask)\s*\(/.test(source)) return true;
  const aliases = source.matchAll(/\{\s*createTask\s*:\s*([A-Za-z_$][\w$]*)\s*\}\s*=\s*await\s+import\(\s*['"][^'"]*actions\.js['"]\s*\)/g);
  for (const [, alias] of aliases) {
    if (new RegExp(`(?:^|[^\\w$])${escapeRegex(alias)}\\s*\\(`).test(source)) return true;
  }
  return false;
}

describe('task creation inventory', () => {
  it('colocated permanent tests are excluded while production task writers remain scanned', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'task-inventory-boundary-'));
    try {
      await mkdir(path.join(root, '__tests__'));
      for (const name of ['ledger.test.js', 'ledger.spec.js', 'ledger.js', 'ledger.test-adapter.js', '__tests__/nested.js']) {
        await writeFile(path.join(root, name), 'export const fixture = "INSERT INTO tasks(id) VALUES(1)";');
      }
      const modules = await listProductionModules(root);
      expect(modules.map(file => path.relative(root, file)).sort()).toEqual(['ledger.js', 'ledger.test-adapter.js']);
      expect(await Promise.all(modules.map(file => readFile(file, 'utf8')))).toEqual([
        expect.stringMatching(/INSERT\s+INTO\s+tasks/i), expect.stringMatching(/INSERT\s+INTO\s+tasks/i),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('交办台按 API 来源登记到原子任务创建边界', () => {
    expect(TASK_CREATION_INVENTORY.find(row => row.module === 'task-intake.js')).toEqual({
      module: 'task-intake.js', source: 'api', creates_executable_task: true, migration_status: 'routed',
    });
  });

  it('意图扩展子任务的迁移模块仍登记为API原子创建边界', () => {
    expect(TASK_CREATION_INVENTORY.find(row => row.module === 'routes/tasks-manual-dispatch.js')).toEqual({
      module: 'routes/tasks-manual-dispatch.js', source: 'api', creates_executable_task: true, migration_status: 'routed',
    });
  });

  it('旧Commander核验producer已退役，仅保既有运行读回', () => {
    expect(TASK_CREATION_INVENTORY.find(row => row.module === 'lib/commander-v2-control.js')).toEqual({
      module: 'lib/commander-v2-control.js', source: 'scheduler', creates_executable_task: false, migration_status: 'retired',
    });
  });

  it('候选持续对账责任单由scheduler经原生唯一路由创建',()=>{
    expect(TASK_CREATION_INVENTORY.find(row=>row.module==='lib/workflow-assembly-reconcile-tasks.js')).toEqual({
      module:'lib/workflow-assembly-reconcile-tasks.js',source:'scheduler',creates_executable_task:true,migration_status:'routed',
    });
  });

  it('不再将退役拆解的 OKR tick 列为任务写入入口', () => {
    expect(TASK_CREATION_INVENTORY.some(row => row.module === 'okr-tick.js')).toBe(false);
  });

  it('动态正则转义所有元字符，包括反斜杠', () => {
    expect(escapeRegex('a.b$\\c')).toBe('a\\.b\\$\\\\c');
  });

  it('动态 import 的 createTask 别名调用应被盘点识别', async () => {
    const source = await readFile(new URL('../routes/execution.js', import.meta.url), 'utf8');
    expect(TASK_CREATION_INVENTORY.some(row => row.module === 'routes/execution.js')).toBe(true);
    expect(callsRoutedWriter(source)).toBe(true);
    expect(callsRoutedWriter("const { createTask: makeTask } = await import('../actions.js'); await makeTask({});")).toBe(true);
    expect(callsRoutedWriter("const { createTask: makeTask } = await import('../actions.js');")).toBe(false);
    expect(callsRoutedWriter("const { createTask: $makeTask } = await import('../actions.js'); await $makeTask({});")).toBe(true);
  });

  it('records each executable creation boundary', () => {
    expect(TASK_CREATION_INVENTORY_VERSION).toBe(ROUTER_VERSION);
    expect(TASK_CREATION_INVENTORY.length).toBeGreaterThanOrEqual(33);
    for (const row of TASK_CREATION_INVENTORY) expect(row).toMatchObject({ module: expect.any(String), source: expect.any(String), creates_executable_task: expect.any(Boolean), migration_status: expect.any(String) });
  });

  it('lists every production module that calls the task creation boundary', async () => {
    const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
    const modules = await listProductionModules(sourceRoot);
    const inventoried = new Set(TASK_CREATION_INVENTORY.map((row) => row.module));
    const missing = [];
    for (const modulePath of modules) {
      if (modulePath === path.join(sourceRoot, 'work-routing-store.js')) continue;
      const source = await readFile(modulePath, 'utf8');
      if (callsRoutedWriter(source) || /\btaskCreator\s*\(/.test(source)) {
        const relative = path.relative(sourceRoot, modulePath);
        if (!inventoried.has(relative)) missing.push(relative);
      }
    }
    expect(missing, 'task creation inventory must be generated from production callers').toEqual([]);
  });

  it('routes every inventoried executable boundary through the unique task writer', async () => {
    for (const row of TASK_CREATION_INVENTORY) {
      if (!row.creates_executable_task) continue;
      expect(row.migration_status, row.module).toBe('routed');
      const source = await readFile(new URL(`../${row.module}`, import.meta.url), 'utf8');
      const callsWriterDirectly = callsRoutedWriter(source);
      const callsInjectedWriter = /taskCreator\s*\(/.test(source) && /=\s*createTask\b/.test(source);
      expect(callsWriterDirectly || callsInjectedWriter, row.module).toBe(true);
      if ((callsWriterDirectly || callsInjectedWriter) && row.module !== 'actions.js') {
        const importsActionsBoundary = /(?:from\s+|import\()['"].*actions\.js['"]/.test(source);
        const importsAtomicStore = /(?:from\s+|import\()['"].*work-routing-store\.js['"]/.test(source);
        // 调用者可以经已登记的服务写账。核验服务对原子创建边界的直接依赖。
        let delegatesToWriter=false;
        if(row.delegates_to){
          const target=TASK_CREATION_INVENTORY.find(entry=>entry.module===row.delegates_to);
          const relative='./'+path.relative(path.dirname(row.module),row.delegates_to);
          const imported=source.includes(`from '${relative}'`)||source.includes(`from "${relative}"`);
          const delegated=await readFile(new URL(`../${row.delegates_to}`,import.meta.url),'utf8');
          delegatesToWriter=target?.creates_executable_task===true&&target.migration_status==='routed'&&imported
            &&/(?:from\s+|import\()['"].*(?:actions|work-routing-store)\.js['"]/.test(delegated)
            &&callsRoutedWriter(delegated);
        }
        expect(importsActionsBoundary || importsAtomicStore || delegatesToWriter, row.module).toBe(true);
      }
      expect(source, row.module).not.toMatch(/INSERT\s+INTO\s+tasks/i);
    }
  });

  it('forbids production task writes outside the unique atomic routing store', async () => {
    const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
    const modules = await listProductionModules(sourceRoot);
    const violations = [];

    for (const modulePath of modules) {
      if (modulePath === path.join(sourceRoot, 'work-routing-store.js')) continue;
      const source = await readFile(modulePath, 'utf8');
      if (/INSERT\s+INTO\s+tasks/i.test(source)) {
        violations.push(path.relative(sourceRoot, modulePath));
      }
    }

    expect(violations, 'all executable task writes must create an atomic Routing Receipt').toEqual([]);
  });
});
