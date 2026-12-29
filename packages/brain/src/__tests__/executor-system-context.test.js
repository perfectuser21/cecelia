import { it, expect, vi } from 'vitest';
import { preparePrompt } from '../executor.js';

vi.mock('../db.js', () => ({ default: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('../learning-retriever.js', () => ({ buildLearningContext: vi.fn(async () => '') }));

it('派发背景保留 Brain 身份，开发范围遵循原单授权', async () => {
  const prompt = await preparePrompt({ task_type: 'dev', title: '仅开 PR', payload: { delivery_scope: 'pr_only' } }, '/dev');
  expect(prompt).toContain('执行手');
  expect(prompt).toContain('localhost:5221');
  expect(prompt).toContain('38.23.47.81');
  expect(prompt).toContain('仅开 PR');
  expect(prompt).toContain('P-Stack');
  expect(prompt).toContain('原单授权');
  expect(prompt).not.toContain('CI → 合并');
});
