import { describe, expect, it, vi } from 'vitest';
import { runOpenAIAgentWithSkill } from './openai-agents-client.js';

const OPTS = { apiKey: 'test-only', model: 'gpt-6-astra', prompt: '只回复校验词', timeoutMs: 2_000 };

describe('runOpenAIAgentWithSkill', () => {
  const skill = { name: 'example-skill', files: [
    { path: 'SKILL.md', content: '技能说明' },
    { path: 'references/guide.md', content: '依赖内容' },
  ] };

  it.each([
    ['技能名穿越', { ...skill, name: '../escape' }],
    ['绝对路径', { ...skill, files: [{ path: '/SKILL.md', content: '' }] }],
    ['目录穿越', { ...skill, files: [...skill.files, { path: 'references/../secret', content: '' }] }],
    ['反斜杠', { ...skill, files: [...skill.files, { path: 'references\\secret', content: '' }] }],
    ['重复文件', { ...skill, files: [...skill.files, skill.files[0]] }],
    ['文件和目录冲突', { ...skill, files: [...skill.files, { path: 'references', content: '' }] }],
    ['缺少入口', { ...skill, files: [skill.files[1]] }],
    ['过多文件', { ...skill, files: Array.from({ length: 101 }, (_, i) => ({ path: `${i}`, content: '' })) }],
    ['内容超限', { ...skill, files: [{ path: 'SKILL.md', content: '中'.repeat(700_000) }] }],
    ['额外环境参数', { ...skill, environment: { network: 'enabled' } }],
    ['额外文件参数', { ...skill, files: [{ ...skill.files[0], source: '/etc/passwd' }] }],
  ])('拒绝%s且不发起请求', (_, invalidSkill) => {
    const fetchImpl = vi.fn();
    expect(() => runOpenAIAgentWithSkill({ ...OPTS, fetchImpl }, invalidSkill)).toThrow(TypeError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

});
