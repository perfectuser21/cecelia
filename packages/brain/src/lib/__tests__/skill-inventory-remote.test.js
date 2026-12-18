/**
 * 远端采集（Skill 台账投影 PR1a）：函数自包含，toString() 送 mmv 交给 node - 执行。
 * 这里用临时 HOME 造现役目录和已退役目录，直接调用一次，再经 node - 真跑一次。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { collectSkillInventory, buildRemoteProgram, buildRemoteShell } from '../skill-inventory-remote.js';

let home;
const skill = (dir, name, body = '') => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} 描述\n---\n# ${name}\n${body}`);
};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'skinv-'));
  const repo = join(home, 'perfect21/zenithjoy-skills');
  skill(join(repo, 'alpha'), 'alpha', 'repo 原件');
  mkdirSync(join(repo, 'alpha/scripts'), { recursive: true });
  writeFileSync(join(repo, 'alpha/scripts/run.sh'), 'echo hi');
  mkdirSync(join(home, '.claude/skills'), { recursive: true });
  symlinkSync(join(repo, 'alpha'), join(home, '.claude/skills/alpha'));
  symlinkSync(join(repo, 'gone-away'), join(home, '.claude/skills/ghost'));
  skill(join(home, '.claude/skills/local-only'), 'local-only');
  skill(join(home, '.agents/skills/superpowers/brainstorming'), 'brainstorming');
  skill(join(home, '.openclaw/skills/retired'), 'retired');
  writeFileSync(join(home, '.openclaw/openclaw.json'), JSON.stringify({ agents: { entries: { a: {} } } }));
  writeFileSync(join(home, 'fake-openclaw'), '#!/bin/sh\ntouch "$0.called"\n', { mode: 0o755 });
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('collectSkillInventory', () => {
  it('Claude Code：跟随软链收有效 skill，悬空软链单列 broken', async () => {
    const inv = await collectSkillInventory({ home });
    expect(inv.ok).toBe(true);
    const c = inv.sources.claude;
    expect(c.status).toBe('ok');
    expect(c.items.map((i) => i.name).sort()).toEqual(['alpha', 'local-only']);
    expect(c.broken).toEqual(['ghost']);
    const alpha = c.items.find((i) => i.name === 'alpha');
    expect(alpha.real_path).toContain('zenithjoy-skills/alpha/SKILL.md');
    expect(alpha.files).toEqual(expect.arrayContaining(['SKILL.md', 'scripts/run.sh']));
    expect(inv.contents[alpha.digest]).toContain('repo 原件');
  });

  it('~/.agents/skills 支持一层分组；repo 只看根目录一层', async () => {
    const inv = await collectSkillInventory({ home });
    expect(inv.sources.agents.items.map((i) => i.name)).toEqual(['brainstorming']);
    expect(inv.sources.repo.items.map((i) => i.name)).toEqual(['alpha']);
  });

  it('即使遗留配置和旧命令都存在，也仅扫描现役来源', async () => {
    const bin = join(home, 'fake-openclaw');
    const inv = await collectSkillInventory({ home, openclawBin: bin });
    expect(existsSync(bin + '.called')).toBe(false);
    expect(Object.keys(inv.sources).sort()).toEqual(['agents', 'claude', 'repo']);
    expect(JSON.stringify(inv.contents)).not.toContain('retired');
    expect(existsSync(join(home, '.openclaw/skills/retired/SKILL.md'))).toBe(true);
  });

  it('单个根目录缺失标记 fail，其余来源仍能采集', async () => {
    const inv = await collectSkillInventory({ home, repoRoot: join(home, 'nope') });
    expect(inv.sources.repo.status).toBe('fail');
    expect(inv.sources.claude.status).toBe('ok');
    expect(inv.sources.agents.status).toBe('ok');
    const empty = await collectSkillInventory({ home: join(home, 'nope') });
    expect(empty.sources.claude.status).toBe('fail');
    expect(empty.sources.agents.status).toBe('fail');
  });
});

describe('buildRemoteProgram', () => {
  it('函数体自包含：不含 import( 与 vitest 改写痕迹', () => {
    const src = collectSkillInventory.toString();
    expect(src).not.toMatch(/\bimport\(/);
    expect(src).not.toMatch(/__vite_ssr|__vi_/);
  });

  it('base64 后 ≤ 90KB（Linux 单参数 128KB 上限留余量）', () => {
    const b64 = Buffer.from(buildRemoteProgram({ home })).toString('base64');
    expect(b64.length).toBeLessThan(90 * 1024);
  });

  it('经 node - 真跑输出合法 JSON', () => {
    const out = execFileSync('node', ['-'], { input: buildRemoteProgram({ home }), encoding: 'utf8' });
    const inv = JSON.parse(out);
    expect(inv.ok).toBe(true);
    expect(inv.sources.claude.items.length).toBeGreaterThan(0);
    expect(Object.keys(inv.sources).sort()).toEqual(['agents', 'claude', 'repo']);
  });

  it('远端 shell 带 PATH 并用 base64 送达（命令行里没有单引号）', () => {
    const sh = buildRemoteShell('console.log(1)');
    expect(sh).toMatch(/^export PATH=\/opt\/homebrew\/bin:\/usr\/local\/bin:\$PATH; echo [A-Za-z0-9+/=]+ \| \(base64 -d 2>\/dev\/null \|\| base64 -D\) \| node -$/);
  });
});
