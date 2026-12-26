import { createElement } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildCoreConfig, coreFeatures } from './index';
import type { CoreConfig } from './types';

describe('Cecelia 主导航', () => {
  let config: CoreConfig;

  beforeAll(async () => {
    config = await buildCoreConfig();
  });

  it('三个旧 DevGate 地址只跳转到现役 Engine 页面', () => {
    for (const path of ['/system/devgate', '/devgate', '/ops/devgate']) {
      expect(config.allRoutes.filter(route => route.path === path)).toEqual([
        expect.objectContaining({ redirect: '/system/engine' }),
      ]);
    }
    expect(config.pageComponents.DevGateMetrics).toBeUndefined();
    expect(config.allRoutes.find(route => route.path === '/system/engine')).toMatchObject({
      component: 'SystemTabbed', requireAuth: true,
    });
    expect(config.pageComponents.SystemTabbed).toBeTypeOf('function');
  });

  it('网站功能清单不再提供旧 DevGate 入口', async () => {
    const page = await config.pageComponents.WebsiteFunctionsPage();
    const view = render(createElement(page.default));
    fireEvent.change(view.getByLabelText('搜索功能'), { target: { value: '/api/devgate/' } });
    expect(view.queryAllByRole('article')).toHaveLength(0);
  });

  it('旧 PRD 调度地址只转到需要登录的任务列表', () => {
    for (const path of ['/scheduler', '/ops/scheduler', '/today/scheduler', '/today/queue']) {
      expect(config.allRoutes.filter(route => route.path === path)).toEqual([
        expect.objectContaining({ redirect: '/workbench/tasks' }),
      ]);
    }
    expect(config.allRoutes.find(route => route.path === '/workbench/tasks')).toMatchObject({
      component: 'WorkbenchTasks', requireAuth: true,
    });
    expect(config.pageComponents.WorkbenchTasks).toBeTypeOf('function');
    expect(config.pageComponents.Scheduler).toBeUndefined();
  });

  it('只展示三个可折叠分类及其职责内的入口', () => {
    expect(config.navGroups).toHaveLength(1);
    expect(config.navGroups[0].title).toBe('');
    expect(config.navGroups[0].items.map(item => ({
      label: item.label,
      path: item.path,
      children: item.children?.map(child => child.path),
    }))).toEqual([
      {
        label: '运行与诊断', path: '/system',
        children: [
          '/system', '/system/cecelia', '/system/automation', '/system/engine',
          '/map', '/system/feature-map', '/test-pyramid', '/traces', '/website-functions',
          '/workbench/activity', '/knowledge/dev-log', '/cecelia/growth', '/cecelia/evolution',
        ],
      },
      {
        label: 'AI 管理', path: '/system/team',
        children: ['/account-usage', '/system/team', '/knowledge/memory', '/settings'],
      },
      {
        label: '机器资源', path: '/machines',
        children: ['/machines', '/system/infra', '/live-monitor', '/system/claude'],
      },
    ]);
  });

  it('21 个终端入口去重且全部登记页面加载器', () => {
    const leaves = config.navGroups.flatMap(group => group.items.flatMap(item => item.children ?? [item]));
    expect(leaves).toHaveLength(21);
    expect(leaves.find(item => item.path === '/website-functions')?.label).toBe('网站功能');
    expect(leaves.find(item => item.path === '/map')?.label).toBe('执行与证据');
    expect(config.allRoutes.find(route => route.path === '/ledger')?.component).toBe('LedgerPage');
    expect(leaves.find(item => item.path === '/account-usage')?.label).toBe('AI 额度');
    expect(new Set(leaves.map(item => item.path)).size).toBe(21);
    for (const item of leaves) {
      const route = config.allRoutes.find(route => route.path === item.path);
      expect(route?.component, item.path).toBeTruthy();
      expect(config.pageComponents[route!.component!], item.path).toBeTypeOf('function');
    }
  });

  it('主导航21入口实际加载模块并导出可渲染页面', async () => {
    const leaves = config.navGroups.flatMap(group => group.items.flatMap(item => item.children ?? [item]));
    for (const item of leaves) {
      const route = config.allRoutes.find(route => route.path === item.path)!;
      const loaded = await config.pageComponents[route.component!]();
      expect(loaded.default, item.path).toBeTypeOf('function');
    }
  });

  it('运行健康入口只匹配自身，避免跨机器与 AI 管理分类高亮', () => {
    const health = config.navGroups.flatMap(group => group.items.flatMap(item => item.children ?? []))
      .find(item => item.path === '/system');
    expect(health).toMatchObject({ exact: true });
  });

  it('主导航收口后保留全部 manifest 路由和页面加载器', async () => {
    const manifests = await Promise.all(Object.values(coreFeatures).map(loader => loader().then(module => module.default)));
    for (const manifest of manifests) {
      for (const route of manifest.routes) {
        expect(config.allRoutes).toContainEqual(expect.objectContaining({
          path: route.path,
          ...(route.redirect ? { redirect: route.redirect } : { component: route.component }),
        }));
      }
    }
    expect(config.pageComponents).toEqual(Object.assign({}, ...manifests.map(manifest => manifest.components)));
  });

  it('任务规划、内容生产、知识记录与 Notion 维护入口不再出现在主导航', () => {
    const visiblePaths = config.navGroups.flatMap(group => group.items.flatMap(item => [item.path, ...(item.children?.map(child => child.path) ?? [])]));
    for (const path of [
      '/workbench/inbox', '/cecelia/chat', '/workbench/overview', '/workbench/tasks', '/workbench/projections',
      '/gtd', '/gtd/inbox', '/gtd/area', '/gtd/projects', '/gtd/tasks', '/gtd/knowledge',
      '/today', '/pipeline', '/strategist',
      '/knowledge/decisions',
      '/knowledge/designs', '/knowledge/diary', '/cecelia/diary', '/clips',
    ]) {
      expect(visiblePaths, path).not.toContain(path);
      expect(config.allRoutes.some(route => route.path === path), path).toBe(true);
    }
    expect(visiblePaths).toContain('/knowledge/memory');
  });

  it.each(['/okr', '/work/okr', '/gtd/okr', '/okr/tree', '/work/okr/area/:areaId', '/okr-roadmap', '/knowledge/strategy-tree'])('%s 已退休，不注册深链或导航', path => {
    expect(config.allRoutes.some(route => route.path === path)).toBe(false);
    const visiblePaths = config.navGroups.flatMap(group => group.items.flatMap(item => [item.path, ...(item.children?.map(child => child.path) ?? [])]));
    expect(visiblePaths).not.toContain(path);
  });

  it.each(['/gtd/warroom', '/gtd/warroom/:areaId'])('%s 保留跳转到流水线的兼容入口', path => {
    expect(config.allRoutes.filter(route => route.path === path)).toEqual([
      { path, redirect: '/pipeline', requireAuth: false },
    ]);
  });

  it.each(['/', '/workbench'])('%s 默认进入运行与诊断', path => {
    expect(config.allRoutes.find(route => route.path === path)?.redirect).toBe('/system');
  });
});

it('最终配置中系统兼容路径只有一个所有者且匹配现行跳转', async () => {
  const config = await buildCoreConfig();
  for (const path of ['/ops/live', '/vps-monitor', '/ops/system/vps', '/claude-monitor', '/claude-stats', '/ops/claude', '/ops/claude/stats', '/performance']) {
    expect(config.allRoutes?.filter(route => route.path === path)).toHaveLength(1);
  }
  expect(config.allRoutes?.find(route => route.path === '/vps-monitor')?.redirect).toBe('/system/infra');
});
