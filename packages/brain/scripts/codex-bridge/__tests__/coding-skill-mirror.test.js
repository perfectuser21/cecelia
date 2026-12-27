import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

let fixture;
afterEach(() => { if (fixture) rmSync(fixture, { recursive: true, force: true }); });

it('将固定发行的完整技能资源校验复制到隔离副本，并拒绝修改的源文件', () => {
  fixture = execFileSync('realpath', [mkdtempSync(join(tmpdir(), 'skill-mirror-'))], {encoding:'utf8'}).trim();
  const privateRoot = join(fixture, 'private'), adapter = join(privateRoot, 'adapter'), root = join(fixture, 'isolated');
  mkdirSync(root); mkdirSync(adapter, {recursive:true});
  const files = {
    '.claude/skills/dev/SKILL.md': 'fixed dev',
    '.claude/skills/dev/scripts/watch-pr': 'fixed watcher',
    '.claude/skills/engine-ship/scripts/record-candidate.py': 'fixed candidate',
    '.claude/skills/engine-ship/scripts/candidate_retry.py': 'fixed retry',
  };
  const hashes = {};
  for (const [name, content] of Object.entries(files)) {
    const path = join(adapter, name); mkdirSync(dirname(path), {recursive:true}); writeFileSync(path, content);
    hashes[name] = createHash('sha256').update(content).digest('hex');
  }
  const revision = 'a'.repeat(40);
  writeFileSync(join(adapter, '.skills-source.json'), JSON.stringify({revision}));
  writeFileSync(join(adapter, '.skills-source-state.json'), JSON.stringify({revision, files:hashes}));
  const helper = fileURLToPath(new URL('../coding-skill.sh', import.meta.url));
  const run = () => execFileSync('bash', ['-c', 'source "$1"; prepare_managed_skill_mirror', 'fixture', helper], {
    env:{...process.env, REPO_ROOT:adapter, WORKTREE_BASE:root}, encoding:'utf8', stdio:'pipe',
  });
  run();
  for (const [name, content] of Object.entries(files)) expect(readFileSync(join(root,'.managed-skills',name),'utf8')).toBe(content);
  if (process.platform === 'darwin' && existsSync('/opt/homebrew/bin/python3')) {
    const policy = `permissions={"commander_activity"={"extends"=":read-only","filesystem"={${JSON.stringify(privateRoot)}="deny",${JSON.stringify(adapter)}="read",${JSON.stringify(root)}="read"},"network"={"enabled"=true}}}`;
    const check = 'import pathlib,sys; pathlib.Path(sys.argv[1]).resolve(strict=True)';
    const sandbox = path => execFileSync('codex', ['sandbox','-c',policy,'-P','commander_activity','--','/opt/homebrew/bin/python3','-c',check,path], {stdio:'pipe'});
    expect(() => sandbox(join(adapter,'.claude/skills/dev/scripts/watch-pr'))).toThrow();
    expect(() => sandbox(join(root,'.managed-skills/.claude/skills/dev/scripts/watch-pr'))).not.toThrow();
  }
  writeFileSync(join(adapter, '.claude/skills/dev/SKILL.md'), 'tampered');
  expect(run).toThrow();
});
