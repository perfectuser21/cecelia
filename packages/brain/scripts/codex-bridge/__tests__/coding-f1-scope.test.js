import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { automaticF1Domain } from '../../../src/workflow-foundation/director-f1-domains.js';

let root;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

it.each([
  ['ci', '修复 CI 脚本'], ['ci_tests', '补充 CI 并发回归测试'],
  ['worktree', '改进工作树治理工具'], ['worktree_tests', '补充工作树回收测试'],
])('受管 runner 为 %s 收窄权限并拒绝篡改的写集', (domain, goal) => {
  root = mkdtempSync(join(tmpdir(), 'director-scope-'));
  root = execFileSync('realpath', [root], { encoding:'utf8' }).trim();
  const source = join(root, 'source'), repo = join(root, 'repository');
  mkdirSync(source);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd:source, stdio:'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Scope Test');
  git('config', 'user.email', 'scope@example.test');
  for (const file of ['.github/workflows/ci.yml', 'scripts/ci/run-basic-check.mjs', 'scripts/ops/cecelia-worktrees.sh',
    'scripts/ci/__tests__/basic-workflow.test.mjs', 'scripts/ci/__tests__/basic-concurrency.test.mjs',
    'scripts/dev/__tests__/accepted-worktree.test.mjs', 'scripts/dev/__tests__/janitor-daily.test.mjs',
    'scripts/dev/hooks/__tests__/worktree-manage-scan-main-guard.test.sh', 'outside', '.gitignore']) {
    mkdirSync(dirname(join(source, file)), { recursive:true });
    writeFileSync(join(source, file), file === '.gitignore' ? 'node_modules/\n' : 'before');
  }
  const pkg = {name:'scope-fixture',version:'1.0.0'};
  writeFileSync(join(source,'package.json'),JSON.stringify(pkg));
  writeFileSync(join(source,'package-lock.json'),JSON.stringify({...pkg,lockfileVersion:3,requires:true,packages:{'':pkg}}));
  git('add', '.'); git('commit', '-m', 'fixture'); git('worktree', 'add', '-b', 'cp-test', repo);
  const upstream = join(root, 'upstream'), adapter = join(root, 'adapter'), dev = join(adapter, 'dev');
  mkdirSync(upstream); mkdirSync(adapter); mkdirSync(dev);
  const ugit = (...args) => execFileSync('git', ['-c','core.hooksPath=/dev/null','-C',upstream,...args], {stdio:'pipe'});
  ugit('init','-q','-b','main'); ugit('config','user.name','Scope Test'); ugit('config','user.email','scope@example.test');
  for (const file of ['pstack/skills/poteto-mode/SKILL.md', 'pstack/skills/poteto-mode/worker.md', 'pstack/skills/poteto-mode/playbooks/bug-fix.md', 'cursor-team-kit/skills/deslop/SKILL.md']) {
    mkdirSync(dirname(join(upstream,file)),{recursive:true}); writeFileSync(join(upstream,file),`fixed original ${file}\n`);
  }
  ugit('add','.'); ugit('commit','-qm','fixture');
  const revision = execFileSync('git',['-C',upstream,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  writeFileSync(join(dev,'SKILL.md'),'fixture');
  writeFileSync(join(dev,'pstack.lock.json'),JSON.stringify({repository:'cursor/plugins',revision}));
  const original = `permissions={"commander_activity"={"extends"=":workspace","filesystem"={${JSON.stringify(repo)}="write",${JSON.stringify(root)}="write"},"network"={"enabled"=true}}}`;
  const args = join(root, 'args.json'); writeFileSync(args, JSON.stringify(['-c', original]), { mode:0o600 });
  const rule = automaticF1Domain({title:goal, goal, depends_on:[]});
  expect(rule.name).toBe(domain);
  const scope = { resolver:'director-cecelia-f1-v1', status:'frozen', domain, domain_version:1,
    request_id:'test', exact_paths:rule.exact_paths, path_prefixes:rule.path_prefixes };
  const task = { area_id:'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358', project_id:'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1',
    payload:{ director_coding_scope:scope, director_request_id:'test', base_repo:'perfectuser21/cecelia', depends_on:[], branch:'cp-test' } };
  const helper = fileURLToPath(new URL('../coding-skill.sh', import.meta.url));
  const run = snapshot => execFileSync('bash', ['-c', 'source ./coding-skill.sh; f1_scope_permission_override'], {
    cwd:dirname(helper), encoding:'utf8', stdio:['ignore','pipe','pipe'], env:{ ...process.env, TASK_SNAPSHOT:JSON.stringify(snapshot), PROJECT_ROOT:repo, WORKTREE_BASE:root, CODEX_MANAGED_ARGS_FILE:args },
  });
  execFileSync('bash',['-c','source ./coding-skill.sh; prepare_managed_pstack_source'],{cwd:dirname(helper),encoding:'utf8',stdio:'pipe',env:{...process.env, WORKTREE_BASE:root, REPO_ROOT:adapter, DEV_SKILL_PATH:join(dev,'SKILL.md'), PSTACK_UPSTREAM_LOCAL:upstream}});
  const mirror = join(adapter,'.pstack-home/.local/share/pstack-upstream-20261108');
  for (const file of ['pstack/skills/poteto-mode/SKILL.md','pstack/skills/poteto-mode/worker.md','pstack/skills/poteto-mode/playbooks/bug-fix.md','cursor-team-kit/skills/deslop/SKILL.md']) {
    expect(execFileSync('git',['-C',mirror,'show',`${revision}:${file}`],{encoding:'utf8'})).toBe(`fixed original ${file}\n`);
  }
  const policy = run(task);
  if (domain === 'ci' && process.platform === 'darwin') {
    mkdirSync(join(repo,'.agents'));
    mkdirSync(join(repo,'.codex'));
    const serial = run({...task,payload:{...task.payload,director_coding_scope:{status:'serial'}}});
    expect(serial).toContain(`${JSON.stringify(repo)}="write"`);
    expect(serial).toContain(`${JSON.stringify(root)}="read"`);
    execFileSync('codex',['sandbox','-c',serial,'-P','commander_activity','--','/bin/sh','-c',
      `if printf denied > .agents/denied 2>/dev/null; then exit 1; fi
       if printf denied > .codex/denied 2>/dev/null; then exit 1; fi
       if printf denied > "$1/denied" 2>/dev/null; then exit 1; fi
       printf allowed > serial-fixture
       git -c core.hooksPath=/dev/null add serial-fixture
       git -c core.hooksPath=/dev/null commit -m serial >/dev/null`, 'scope-test',adapter],{cwd:repo,stdio:'pipe'});
  }
  expect(policy).toContain('"extends"=":read-only"');
  expect(policy).toContain(`${JSON.stringify(repo)}="read"`);
  expect(policy).toContain(`${JSON.stringify(join(repo, scope.exact_paths[0]))}="write"`);
  expect(policy).not.toContain(`${JSON.stringify(join(repo, 'outside'))}="write"`);
  expect(policy).toContain(`${JSON.stringify(join(repo, 'node_modules'))}="write"`);
  expect(policy).toContain(`${JSON.stringify(join(root, '.scope-tmp'))}="write"`);
  expect(readFileSync(join(repo, 'outside'), 'utf8')).toBe('before');
  if (process.platform === 'darwin') {
    const hereDoc = join(root,'.scope-tmp','heredoc.sh');
    writeFileSync(hereDoc, `#!/bin/bash\ncat <<'FIXTURE_END' >/dev/null\n${'x'.repeat(10000)}\nFIXTURE_END\n`);
    execFileSync('codex', ['sandbox', '-c', policy, '-c', `shell_environment_policy.set.TMPDIR=${JSON.stringify(join(root,'.scope-tmp'))}`, '-c', 'shell_environment_policy.set.PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"', '-P', 'commander_activity', '--', '/bin/sh', '-c',
      `printf allowed > "$1"
       if printf denied > outside 2>/dev/null; then exit 1; fi
       test "$TMPDIR" = "$2"
       bash -c '(( BASH_VERSINFO[0] >= 4 ))'
       bash "$5"
       if printf denied > "$3/denied" 2>/dev/null; then exit 1; fi
       GIT_NO_LAZY_FETCH=1 git -C "$3" show "$4:cursor-team-kit/skills/deslop/SKILL.md" | grep -q 'fixed original'
       node -e 'require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "scope-"))'
       npm_config_cache="$PWD/node_modules/.cache/npm" npm_config_logs_dir="$PWD/node_modules/.cache/logs" npm ci --ignore-scripts --no-audit --no-fund >/dev/null
       git -c core.hooksPath=/dev/null add "$1"
       git -c core.hooksPath=/dev/null commit -m scoped >/dev/null`, 'scope-test', scope.exact_paths[0], join(root,'.scope-tmp'), mirror, revision, hereDoc], { cwd:repo, stdio:'pipe', env:{...process.env,TMPDIR:'/tmp'} });
    expect(readFileSync(join(repo, 'outside'), 'utf8')).toBe('before');
    expect(readFileSync(join(repo, scope.exact_paths[0]), 'utf8')).toBe('allowed');
    if (domain === 'worktree_tests') {
      const test = resolve('../../scripts/dev/__tests__/scoped-process-fixture.test.mjs');
      execFileSync('codex', ['sandbox','-c',policy,'-c',`shell_environment_policy.set.TMPDIR=${JSON.stringify(join(root,'.scope-tmp'))}`,'-P','commander_activity','--',process.execPath,'--test',test], {cwd:repo,stdio:'pipe',env:{...process.env,TMPDIR:'/tmp'}});
    }
  }
  expect(() => run({ ...task, payload:{ ...task.payload, director_coding_scope:{ ...scope, exact_paths:['outside'] } } })).toThrow();
});
