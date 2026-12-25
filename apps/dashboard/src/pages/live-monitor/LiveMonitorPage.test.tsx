/**
 * LiveMonitorPage v19 (Live Monitor v3.6) - 基础渲染测试
 * 变更：新增 DEV STEPS 面板（DevStepPanel），展示 /dev 任务步骤进度
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
// @types/react@19 与 react-router-dom@6 类型兼容性补丁
const MemoryRouterComp = MemoryRouter as any;
import LiveMonitorPage from './LiveMonitorPage';

// Mock react-router-dom 避免 React 18/19 双实例冲突
// （monorepo 中 apps/api 依赖 React 19 导致 root node_modules/react 为 v19，
//   而 react-router 在 root 会加载 React 19，但 react-dom 在 dashboard 本地为 React 18）
vi.mock('react-router-dom', () => ({
  MemoryRouter: ({ children }: any) => children,
  useNavigate: () => vi.fn(),
}));

// Mock recharts 避免 CI 环境 happy-dom 中 SVG/ResizeObserver 兼容问题
vi.mock('recharts', () => ({
  LineChart: ({ children }: { children: React.ReactNode }) => React.createElement('div', { 'data-testid': 'line-chart' }, children),
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => React.createElement('div', { 'data-testid': 'responsive-container' }, children),
}));

// Mock fetch
beforeEach(() => {
  vi.useFakeTimers();
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({}),
  }) as any;
});

function renderWithRouter() {
  return render(
    <MemoryRouterComp>
      <LiveMonitorPage />
    </MemoryRouterComp>
  );
}

describe('LiveMonitorPage v19', () => {
  it('渲染顶部栏标识（无 CECELIA NOC）', () => {
    renderWithRouter();
    expect(screen.getByText('LIVE')).toBeInTheDocument();
    expect(screen.queryByText('CECELIA NOC')).not.toBeInTheDocument();
  });

  it('保留 Projects 区块而不再渲染旧 OKR 总览', () => {
    renderWithRouter();
    expect(screen.queryByText('OKR 总览')).not.toBeInTheDocument();
    expect(screen.getByText('Projects')).toBeInTheDocument();
  });

  it('渲染左栏 INFRA 合并区块（US + HK）', () => {
    renderWithRouter();
    expect(screen.getByText('INFRA')).toBeInTheDocument();
    expect(screen.getByText('US')).toBeInTheDocument();
    expect(screen.getByText('HK')).toBeInTheDocument();
  });

  it('渲染左栏 BRAIN 区块', () => {
    renderWithRouter();
    expect(screen.getByText('BRAIN')).toBeInTheDocument();
  });

  it('只轮询现役 Codex 账号，并展示单周窗与未知状态', async () => {
    vi.mocked(fetch).mockImplementation(async url => Response.json(url === '/api/brain/codex-usage'
      ? { ok: true, usage: {
          team1: { verdict: 'unknown', primaryUsedPct: 2, secondaryUsedPct: 3 },
          team6: { verdict: 'usable', primaryUsedPct: null, secondaryUsedPct: 37 },
        } }
      : {}));
    await act(async () => { renderWithRouter(); });
    expect(screen.queryByText('ACC')).not.toBeInTheDocument();
    expect(screen.getAllByText(/^CDX\d$/).map(node => node.textContent)).toEqual(['CDX1', 'CDX6']);
    expect(screen.getByText('37%')).toBeInTheDocument();
    expect(screen.getByTitle('查看 Codex 用量详情')).toHaveTextContent('未知CDX1');
    expect(screen.getByTitle('推荐账号')).toHaveTextContent('37%CDX67d');
    expect(fetch).not.toHaveBeenCalledWith('/api/brain/account-usage');
  });

  it('渲染左栏 AGENTS 区块', () => {
    renderWithRouter();
    expect(screen.getByText('AGENTS')).toBeInTheDocument();
  });

  it('Projects 区块显示空状态', () => {
    renderWithRouter();
    expect(screen.getByText('暂无活跃项目')).toBeInTheDocument();
  });

  it('无 Agent 时显示空闲状态', () => {
    renderWithRouter();
    expect(screen.getByText('空闲')).toBeInTheDocument();
  });

  it('不再显示旧全局目标占位', () => {
    renderWithRouter();
    expect(screen.queryByText('全局目标未设置')).not.toBeInTheDocument();
  });

  it('DevStepPanel: 渲染 DEV STEPS 区块标签', () => {
    renderWithRouter();
    expect(screen.getByText('DEV STEPS')).toBeInTheDocument();
  });

  it('DevStepPanel: 无 /dev 任务时显示空状态', () => {
    // fetch 默认返回空 {} / []，activeTasks 为空
    renderWithRouter();
    expect(screen.getByText('无运行中的 /dev 任务')).toBeInTheDocument();
  });

  it('DevStepPanel: 有 dev 任务时显示步骤编号和标题', async () => {
    const devTask = {
      id: 'test-task-1',
      title: '测试开发任务',
      priority: 'P1',
      status: 'in_progress',
      project_id: null,
      created_at: '2026-03-15T00:00:00Z',
      task_type: 'dev',
      custom_props: { dev_step: 2, dev_step_name: 'Code' },
    };

    // 设置 fetch 在渲染前
    (global.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('status=in_progress')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([devTask]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    await act(async () => {
      renderWithRouter();
    });
    // act flush promises + state updates
    await act(async () => {});

    // 步骤编号 S2 应显示
    expect(screen.getByText('S2')).toBeInTheDocument();
    // 步骤名 Code 应显示
    expect(screen.getByText('Code')).toBeInTheDocument();
  });

  it('DevStepPanel: dev 任务无 custom_props 时显示"步骤未知"', async () => {
    const devTask = {
      id: 'test-task-2',
      title: '无步骤信息任务',
      priority: 'P0',
      status: 'in_progress',
      project_id: null,
      created_at: '2026-03-15T00:00:00Z',
      task_type: 'dev',
      custom_props: {},
    };

    (global.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('status=in_progress')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([devTask]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    await act(async () => {
      renderWithRouter();
    });
    await act(async () => {});

    expect(screen.getByText('步骤未知')).toBeInTheDocument();
  });

  it('fetch 调用使用 /api/brain/projects（不再使用旧的 /api/tasks/projects）', () => {
    renderWithRouter();
    const calls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[0] as string);
    const hasBrainProjects = calls.some((url) => url.includes('/api/brain/projects'));
    const hasOldPath = calls.some((url) => url.includes('/api/tasks/projects'));
    expect(hasBrainProjects).toBe(true);
    expect(hasOldPath).toBe(false);
  });

  it('Projects 区块：okr_projects 返回 title/kr_id 时，归一化后正确显示项目名', async () => {
    const brainProject = {
      id: 'proj-1',
      title: '测试项目标题',
      kr_id: 'kr-999',
      status: 'active',
      parent_id: null,
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
      end_date: null,
    };

    (global.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/brain/projects')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([brainProject]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    await act(async () => { renderWithRouter(); });
    await act(async () => {});

    // 归一化后 name 应来自 title 字段
    expect(screen.getByText('测试项目标题')).toBeInTheDocument();
  });

  it('DevStepPanel: 非 dev 类型任务不显示在 DEV STEPS 面板', async () => {
    const nonDevTask = {
      id: 'test-task-3',
      title: '非dev任务',
      priority: 'P1',
      status: 'in_progress',
      project_id: null,
      created_at: '2026-03-15T00:00:00Z',
      task_type: 'other',
      custom_props: { dev_step: 1 },
    };

    (global.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('status=in_progress')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([nonDevTask]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    await act(async () => {
      renderWithRouter();
    });
    await act(async () => {});

    // 非 dev 任务过滤后，面板显示空状态
    expect(screen.getByText('无运行中的 /dev 任务')).toBeInTheDocument();
  });
  it.each(['network','http'])('单源%s失败标明不可用，恢复后再失败保留采样时间',async mode=>{
    let failed=true;
    (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(async(url:string)=>{
      if(url.includes('status=in_progress')&&failed){if(mode==='network')throw Error('owned source offline');return {ok:false,json:async()=>({error:'offline'})};}
      return {ok:true,json:async()=>url.includes('/tasks?')?[]:{}};
    });
    await act(async()=>{renderWithRouter();});
    expect(screen.getByTestId('live-monitor-source-errors')).toHaveTextContent('运行任务不可用');
    expect(screen.getByTestId('live-monitor-source-errors')).toHaveTextContent('暂无有效采样');
    failed=false;
    await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
    expect(screen.queryByTestId('live-monitor-source-errors')).not.toBeInTheDocument();
    const sampledAt=new Date().toLocaleTimeString('zh-CN');
    failed=true;
    await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
    expect(screen.getByTestId('live-monitor-source-errors')).toHaveTextContent('保留 '+sampledAt+' 采样');
  });

  it('真实goals响应经normalize仍保留项目所属领域和关联KR', async () => {
    const goals = [
      {id:'area',type:'area_okr',title:'Fixture Area',status:'active',parent_id:null},
      {id:'kr',type:'area_kr',title:'Fixture KR',status:'active',parent_id:'area',current_value:'76'},
      {id:'other',type:'other',title:'Ignored',status:'active'},
    ];
    vi.mocked(fetch).mockImplementation(async input => ({ok:true,json:async()=>String(input)==='/api/brain/goals'?goals:String(input).startsWith('/api/brain/projects?')?[{id:'project',name:'归属可验证的项目',type:'project',status:'active',goal_id:'kr'}]:{}}) as Response);
    await act(async()=>{renderWithRouter();});
    expect(screen.getByText('Fixture Area')).toBeInTheDocument();
    expect(screen.getByText('Fixture KR')).toBeInTheDocument();
    expect(screen.getByText('归属可验证的项目')).toBeInTheDocument();
    expect(screen.queryByText('Ignored')).not.toBeInTheDocument();
  });

});
