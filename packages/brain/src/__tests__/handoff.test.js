/**
 * handoff.test.js — 方案B handoff 模块单测。
 * Spec: docs/superpowers/specs/2026-07-02-handoff-automation-design.md
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import { attachHeadedSession } from '../headed-session-handoff.js';
import os from 'node:os';
import path from 'node:path';
import {
  buildHandoff, renderHandoffMarkdown, saveHandoff,
  getRecentHandoffs, formatHandoffsForPrompt,
  HANDOFF_SCHEMA_VERSION, BASELINE_DATA_SOURCES,
} from '../handoff.js';

// T10：mock capture-inbox（ESM export 无法 vi.spyOn，用工厂 mock；等价断言）
vi.mock('../capture-inbox.js', () => ({ pushCaptureAtom: vi.fn().mockResolvedValue('atom-1') }));
import { pushCaptureAtom } from '../capture-inbox.js';

// 棒2（决策 ee4842a6/3feeae3e）：saveHandoff 对"已 completed 补写 handoff"分支会动态 import 这个模块。
const applyHandoffBriefDeltaMock = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../lib/project-brief-apply.js', () => ({
  applyHandoffBriefDelta: (...args) => applyHandoffBriefDeltaMock(...args),
}));

const TASK_ID = '11111111-2222-3333-4444-555555555555';

describe('buildHandoff', () => {
  it('缺 task_id 抛错', () => {
    expect(() => buildHandoff({})).toThrow(/task_id/);
  });

  it('最小输入产完整 schema：默认值 + 基线 data_sources', () => {
    const h = buildHandoff({ task_id: TASK_ID });
    expect(h.schema_version).toBe(HANDOFF_SCHEMA_VERSION);
    expect(h.task_id).toBe(TASK_ID);
    expect(h.initiative_id).toBeNull();
    expect(h.journey_id).toBeNull();
    expect(h.verdict).toBeNull();
    expect(h.done).toEqual([]);
    expect(h.data_sources).toEqual(BASELINE_DATA_SOURCES);
    expect(h.artifacts).toEqual({ pr_urls: [], sprint_dir: null, branch: null, docs: [] });
    expect(new Date(h.created_at).toString()).not.toBe('Invalid Date');
  });

  it('截断：每组 >20 条截到 20，单条 >200 字截断加省略号', () => {
    const long = 'x'.repeat(300);
    const h = buildHandoff({ task_id: TASK_ID, done: Array.from({ length: 30 }, () => long) });
    expect(h.done).toHaveLength(20);
    expect(h.done[0].length).toBe(201);
    expect(h.done[0].endsWith('…')).toBe(true);
  });

  it('过滤非字符串与空白项', () => {
    const h = buildHandoff({ task_id: TASK_ID, done: ['ok', '', '  ', null, 42] });
    expect(h.done).toEqual(['ok']);
  });

  it('data_sources 全为无效项 → clamp 后为空，回落基线', () => {
    const h = buildHandoff({ task_id: TASK_ID, data_sources: [42] });
    expect(h.data_sources).toEqual(BASELINE_DATA_SOURCES);
  });
});

describe('renderHandoffMarkdown', () => {
  it('含全部关键段与字段', () => {
    const h = buildHandoff({
      task_id: TASK_ID, title: '测试任务', verdict: 'PASS',
      done: ['ws1 已合并'], not_done: ['ws2 未完成'], next_steps: ['加厚'],
      artifacts: { pr_urls: ['https://github.com/x/y/pull/1'], sprint_dir: 'sprints/x', branch: null, docs: [] },
    });
    const md = renderHandoffMarkdown(h);
    for (const t of ['# Handoff', '测试任务', 'PASS', '完成了什么', 'ws1 已合并', '没完成什么', 'ws2 未完成', '下一步', '加厚', '数据源', 'pull/1', 'sprints/x']) {
      expect(md).toContain(t);
    }
  });
});

describe('saveHandoff', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-test-'));
    process.env.HANDOFF_DOCS_DIR = tmpDir;
  });
  afterEach(() => {
    delete process.env.HANDOFF_DOCS_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('先写 DB（jsonb 合并 UPDATE）再写 markdown 镜像', async () => {
    const pool = { query: vi.fn(async () => ({ rowCount: 1, rows: [] })) };
    const h = buildHandoff({ task_id: TASK_ID, title: 't' });
    const r = await saveHandoff({ pool }, h);
    // 接力棒 PR2 起：UPDATE 之后多一次状态探针（已 completed 才接棒）；第一条仍必须是 UPDATE
    expect(pool.query.mock.calls.length).toBeGreaterThanOrEqual(1);
    const [sql, params] = pool.query.mock.calls[0];
    // 接力棒 458 起：同一条 UPDATE 既覆盖 result.handoff（最新）也追加 result.handoff_log（历史）
    expect(sql).toMatch(/UPDATE tasks\s+SET result = COALESCE\(result, '\{\}'::jsonb\)\s+\|\| jsonb_build_object\('handoff', \$2::jsonb\)/);
    expect(sql).toContain("jsonb_build_object('handoff_log'");
    expect(params[0]).toBe(TASK_ID);
    expect(JSON.parse(params[1]).task_id).toBe(TASK_ID);
    expect(r.dbWritten).toBe(true);
    expect(r.mirrorPath).toMatch(new RegExp(`${TASK_ID.slice(0, 8)}\\.md$`));
    expect(fs.readFileSync(r.mirrorPath, 'utf8')).toContain('# Handoff');
  });

  it('补写交接的镜像文件名只取规范时间', async () => {
    const pool = { query: vi.fn(async () => ({ rowCount: 1, rows: [] })) };
    const handoff = buildHandoff({ task_id: TASK_ID });
    handoff.created_at = '2026-12-30T08:00:00+08:00';
    const saved = await saveHandoff({ pool }, handoff);
    expect(path.basename(saved.mirrorPath)).toBe(`202612300000-${TASK_ID.slice(0, 8)}.md`);
  });

  it('补写有头摘要保留无版本交接的失败、未完成项和证据', async () => {
    const existing = { task_id: TASK_ID, verdict: 'FAIL', not_done: ['未发布'], artifacts: { pr_urls: ['https://github.com/example/app/pull/1'] } };
    const task = { id: TASK_ID, status: 'completed', result: { handoff: existing } };
    const pool = { query: vi.fn(async sql => sql.includes('SELECT id, title, status')
      ? { rows: [task] } : { rowCount: 1, rows: [] }) };
    const session = { sessionId: 's1', linkedTaskIds: [TASK_ID] };
    await attachHeadedSession(pool, { session, summary: '版本核验失败' });
    const [, params] = pool.query.mock.calls.find(([sql]) => sql.includes('UPDATE tasks'));
    const saved = JSON.parse(params[1]);
    expect(saved).toMatchObject(existing);
    expect(saved).not.toHaveProperty('schema_version');
    expect(saved.done[0]).toContain('版本核验失败');
    expect(fs.readFileSync(path.join(tmpDir, fs.readdirSync(tmpDir)[0]), 'utf8')).toContain('未发布');
  });

  it.each([['无版本交接', undefined], ['未知版本交接', 'unknown']])('已完成任务补写%s不派生决策或项目变更', async (_, version) => {
    applyHandoffBriefDeltaMock.mockClear();
    const pool = { query: vi.fn(async sql => sql.includes('SELECT id, title, status')
      ? { rows: [{ id: TASK_ID, status: 'completed' }] } : { rowCount: 1, rows: [] }) };
    const handoff = buildHandoff({ task_id: TASK_ID, next_steps: [{ kind: 'decision', title: '推进部署' }], brief_delta: { status: '成功' } });
    handoff.schema_version = version;
    await saveHandoff({ pool }, handoff);
    expect(pool.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO decisions'))).toBe(false);
    expect(applyHandoffBriefDeltaMock).not.toHaveBeenCalled();
  });

  it('task 不存在（rowCount=0）→ 抛错且不写镜像（防分裂态）', async () => {
    const pool = { query: vi.fn(async () => ({ rowCount: 0 })) };
    const h = buildHandoff({ task_id: TASK_ID });
    await expect(saveHandoff({ pool }, h)).rejects.toThrow(/task not found/);
    expect(fs.readdirSync(tmpDir)).toHaveLength(0);
  });

  it('已完成的 Toonflow 原交接待接棒期间，有头会话不能覆盖和触发另一棒', async () => {
    const pool = { query: vi.fn().mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ post_merge_relay_state: 'pending' }] }) };
    const replacement = buildHandoff({ task_id: TASK_ID, next_steps: [{ kind: 'dispatch_headless', title: '另一棒' }] });
    await expect(saveHandoff({ pool }, replacement)).rejects.toMatchObject({ code: 'TOONFLOW_POST_MERGE_RELAY_PENDING' });
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(tmpDir)).toHaveLength(0);
  });

  it('DB 失败 → 抛错且不写镜像文件（防分裂态）', async () => {
    const pool = { query: vi.fn(async () => { throw new Error('db down'); }) };
    const h = buildHandoff({ task_id: TASK_ID });
    await expect(saveHandoff({ pool }, h)).rejects.toThrow('db down');
    expect(fs.readdirSync(tmpDir)).toHaveLength(0);
  });

  it('镜像写失败 → 不抛错，dbWritten 仍 true，mirrorPath=null', async () => {
    // 注：不能用 '\0' 注入（process.env 赋值会在 \0 处截断，mkdirSync 反而成功）；
    // 改用"父级是普通文件"让 mkdirSync 必抛 ENOTDIR。
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, '');
    process.env.HANDOFF_DOCS_DIR = path.join(blocker, 'sub');
    const pool = { query: vi.fn(async () => ({ rowCount: 1 })) };
    const r = await saveHandoff({ pool }, buildHandoff({ task_id: TASK_ID }));
    expect(r.dbWritten).toBe(true);
    expect(r.mirrorPath).toBeNull();
  });

  describe('brief_delta（棒2，决策 ee4842a6/3feeae3e）', () => {
    beforeEach(() => applyHandoffBriefDeltaMock.mockClear());

    it('任务已 completed 且 handoff 带 brief_delta → 调 applyHandoffBriefDelta(pool, task, handoff)', async () => {
      const pool = { query: vi.fn(async (sql) => {
        if (/SELECT id, title, status/.test(sql)) {
          return { rows: [{ id: TASK_ID, title: 't', status: 'completed', priority: 'P2', task_type: 'dev', payload: {}, parent_task_id: null, project_id: 'proj-1' }] };
        }
        return { rowCount: 1, rows: [] };
      }) };
      const h = buildHandoff({ task_id: TASK_ID, title: 't', brief_delta: { status: '新现状' } });
      await saveHandoff({ pool }, h);
      expect(applyHandoffBriefDeltaMock).toHaveBeenCalledTimes(1);
      const [calledPool, calledTask, calledHandoff] = applyHandoffBriefDeltaMock.mock.calls[0];
      expect(calledPool).toBe(pool);
      expect(calledTask).toMatchObject({ id: TASK_ID, project_id: 'proj-1' });
      expect(calledHandoff.brief_delta).toEqual({ status: '新现状' });
    });

    it('没有 brief_delta → 不调用', async () => {
      const pool = { query: vi.fn(async (sql) => {
        if (/SELECT id, title, status/.test(sql)) {
          return { rows: [{ id: TASK_ID, title: 't', status: 'completed', priority: 'P2', task_type: 'dev', payload: {}, parent_task_id: null, project_id: 'proj-1' }] };
        }
        return { rowCount: 1, rows: [] };
      }) };
      await saveHandoff({ pool }, buildHandoff({ task_id: TASK_ID, title: 't' }));
      expect(applyHandoffBriefDeltaMock).not.toHaveBeenCalled();
    });

    it('任务还没到 completed（in_progress）→ 不调用（终态时机未到）', async () => {
      const pool = { query: vi.fn(async (sql) => {
        if (/SELECT id, title, status/.test(sql)) {
          return { rows: [{ id: TASK_ID, title: 't', status: 'in_progress', priority: 'P2', task_type: 'dev', payload: {}, parent_task_id: null, project_id: 'proj-1' }] };
        }
        return { rowCount: 1, rows: [] };
      }) };
      await saveHandoff({ pool }, buildHandoff({ task_id: TASK_ID, title: 't', brief_delta: { status: 'x' } }));
      expect(applyHandoffBriefDeltaMock).not.toHaveBeenCalled();
    });
  });
});

describe('saveHandoff → capture_atoms 推送（T10）', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-capture-test-'));
    process.env.HANDOFF_DOCS_DIR = tmpDir;
    pushCaptureAtom.mockClear();
  });
  afterEach(() => {
    delete process.env.HANDOFF_DOCS_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('DB 写成功后推送 atom：verdict=FAIL → subtype=FAIL，来源指针指向 tasks/task_id', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rowCount: 1 }) };
    const h = buildHandoff({ task_id: '11111111-1111-1111-1111-111111111111', title: 'T', verdict: 'FAIL', not_done: ['x'] });
    await saveHandoff({ pool }, h);
    expect(pushCaptureAtom).toHaveBeenCalledTimes(1);
    const [, fields] = pushCaptureAtom.mock.calls[0];
    expect(fields.targetType).toBe('handoff');
    expect(fields.targetSubtype).toBe('FAIL');
    expect(fields.routedToTable).toBe('tasks');
    expect(fields.routedToId).toBe('11111111-1111-1111-1111-111111111111');
    expect(fields.content).toContain('T');
  });

  it('PASS 且 next_steps 非「完成，无下一步」→ subtype=PASS+NEXT', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rowCount: 1 }) };
    const h = buildHandoff({ task_id: '11111111-1111-1111-1111-111111111111', verdict: 'PASS', next_steps: ['继续 T11'] });
    await saveHandoff({ pool }, h);
    expect(pushCaptureAtom.mock.calls[0][1].targetSubtype).toBe('PASS+NEXT');
  });

  it('PASS 且 next_steps=[「完成，无下一步」] → subtype=PASS', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rowCount: 1 }) };
    const h = buildHandoff({ task_id: '11111111-1111-1111-1111-111111111111', verdict: 'PASS', next_steps: ['完成，无下一步'] });
    await saveHandoff({ pool }, h);
    expect(pushCaptureAtom.mock.calls[0][1].targetSubtype).toBe('PASS');
  });

  it('DB 写失败（task 不存在）→ 不推送', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rowCount: 0 }) };
    const h = buildHandoff({ task_id: '11111111-1111-1111-1111-111111111111' });
    await expect(saveHandoff({ pool }, h)).rejects.toThrow(/task not found/);
    expect(pushCaptureAtom).not.toHaveBeenCalled();
  });
});

describe('getRecentHandoffs', () => {
  it('无 journeyId 直接返回空数组不查库', async () => {
    const pool = { query: vi.fn() };
    expect(await getRecentHandoffs({ pool }, {})).toEqual([]);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('按 journey 查、排除自身、带 limit', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [{ id: 'a' }] })) };
    const rows = await getRecentHandoffs({ pool }, { journeyId: 'j1', limit: 3, excludeTaskId: TASK_ID });
    expect(rows).toEqual([{ id: 'a' }]);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/payload->>'journey_id' = \$1/);
    expect(sql).toMatch(/result \? 'handoff'/);
    expect(sql).toMatch(/ORDER BY completed_at DESC NULLS LAST/);
    expect(params).toEqual(['j1', TASK_ID, 3]);
  });
});

describe('formatHandoffsForPrompt', () => {
  it('空/无数据 → 空字符串', () => {
    expect(formatHandoffsForPrompt([])).toBe('');
    expect(formatHandoffsForPrompt(null)).toBe('');
  });

  it('压缩：每份 ≤ done3/not_done2/next2 条，含段头', () => {
    const rows = [{
      id: 'a', title: 'ta',
      handoff: {
        title: 'ta', verdict: 'PASS',
        done: ['d1', 'd2', 'd3', 'd4'], not_done: ['n1', 'n2', 'n3'], next_steps: ['s1', 's2', 's3'],
      },
    }];
    const t = formatHandoffsForPrompt(rows);
    expect(t).toContain('## 最近 Handoff');
    expect(t).toContain('ta（verdict=PASS）');
    expect(t).toContain('✅ d3');
    expect(t).not.toContain('d4');
    expect(t).not.toContain('n3');
    expect(t).not.toContain('s3');
  });

  it('handoff=null 行不抛错且输出含段头', () => {
    const t = formatHandoffsForPrompt([{ id: 'x', title: 't', handoff: null }]);
    expect(t).toContain('## 最近 Handoff');
    expect(t).toContain('t（verdict=N/A）');
  });

  it('总长截断 ≤2000 字', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      id: String(i), title: 't', handoff: { title: 'x'.repeat(400), verdict: 'FAIL', done: [], not_done: [], next_steps: [] },
    }));
    expect(formatHandoffsForPrompt(rows).length).toBeLessThanOrEqual(2001);
  });
});
