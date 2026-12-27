import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';

const git = (repo, ...args) => execFileSync('/usr/bin/git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

export function registeredProductCases(fixture, launchPoteto) {
  it.each([
    ['cursor', 'codex', 96],
    ['codex', 'cursor', 96],
    ['cursor', 'cursor', 96],
    ['other', 'codex', 97],
    ['codex', null, 97],
  ])('受管客户端配置 %s 请求 %s 未准入时禁止回退', async (configured, requested, exitCode) => {
    await fixture(async ({ requestFile, options, modelOutput, setWorkspaceShipping, getBinding, setBinding }) => {
      setWorkspaceShipping({ pstack_runtime: configured });
      setBinding({ ...getBinding(), pstack_runtime: requested });
      await expect(launchPoteto(requestFile, options)).rejects.toMatchObject({ exitCode });
      expect(existsSync(modelOutput)).toBe(false);
    });
  });

  it.each(['perfectuser21/zenithjoy-skills', 'perfectuser21/another-product'])(
    '登记的 %s 使用原任务专属 checkout 和独立发行的开发剧本', async registered => {
      await fixture(async ({ job, requestFile, modelOutput, repo, options, skills, skillFiles, worktrees, getBinding }) => {
        const remote = 'https://github.com/' + registered + '.git';
        const transport = url => {
          expect(url).toBe(remote);
          return repo;
        };
        expect(await launchPoteto(requestFile, { ...options, registeredTransport: transport })).toBe(0);
        const { cwd, chosen, args, githubAuthorized, shellGithubAuthorized } = JSON.parse(readFileSync(modelOutput, 'utf8'));
        expect(githubAuthorized && shellGithubAuthorized).toBe(true);
        expect(cwd.startsWith(worktrees + '/')).toBe(true);
        expect(cwd).toContain('/' + job.task_id + '/');
        expect(cwd).toContain('/' + job.run_id + '/');
        expect(git(cwd, 'rev-parse', 'HEAD')).toBe(getBinding().base_sha);
        expect(git(cwd, 'branch', '--show-current')).toBe(job.branch);
        expect(git(cwd, 'remote', 'get-url', 'origin')).toBe(remote);
        expect(existsSync(join(cwd, '.git/objects/info/alternates'))).toBe(false);
        expect(chosen).toEqual(skillFiles.map(file => 'central-old ' + file));
        expect(readFileSync(join(cwd,'.claude/skills/dev/SKILL.md'),'utf8')).toBe('product-controlled dev');
        expect(git(repo, 'status', '--porcelain')).toBe('');
        const permissions = args.find(arg => arg.startsWith('permissions='));
        for (const authority of [skills, repo, dirname(options.profileFile)]) expect(permissions).toContain(JSON.stringify(authority) + '="deny"');
        expect(args.at(-1)).toContain('refs/heads/release/active');
        expect(args.at(-1)).toContain('Poteto Mode');
        expect(args.at(-1)).not.toMatch(/双版实测|独立评审|dod_evidence/);
        expect(args.at(-1)).not.toMatch(/registered_coding_qa_verified|自动启动独立验收/);
      }, { registered });
    });
  it('只有管理员显式选择 worker 身份时复用生产 GitHub 凭据', async () => {
    vi.stubEnv('GH_TOKEN', 'fixture-github-credential');
    try {
      await fixture(async ({job, options, repo, requestFile, modelOutput}) => {
        const worker = { ...options, registeredTransport: () => repo };
        const profile = JSON.parse(readFileSync(options.profileFile));
        const registration = profile.registered_products[job.repo];
        writeFileSync(registration.github_credential_file, JSON.stringify({repository:'wrong/product',token:'fixture'}));
        await expect(launchPoteto(requestFile, worker)).rejects.toThrow('poteto_registered_credential_invalid');
        delete registration.github_credential_file;
        writeFileSync(options.profileFile, JSON.stringify(profile));
        await expect(launchPoteto(requestFile, worker)).rejects.toThrow(/credential|invalid/);
        registration.github_credential = 'worker';
        writeFileSync(options.profileFile, JSON.stringify(profile));
        expect(await launchPoteto(requestFile, worker)).toBe(0);
        expect(JSON.parse(readFileSync(modelOutput)).shellGithubAuthorized).toBe(true);
      }, { registered:'perfectuser21/zenithjoy-skills' });
    } finally { vi.unstubAllEnvs(); }
  });
  it('工作区不能位于产品真身内，运行目录的任一上层也不能指向外部', async () => {
    await fixture(async ({ job, requestFile, repo, options, worktrees, modelOutput }) => {
      const registered = { ...options, registeredTransport: () => repo };
      const profile = JSON.parse(readFileSync(options.profileFile));
      const unsafeRoot = join(repo, 'nested-worktrees');
      mkdirSync(unsafeRoot);
      writeFileSync(options.profileFile, JSON.stringify({ ...profile, worktree_root:unsafeRoot }));
      await expect(launchPoteto(requestFile, registered)).rejects.toThrow('poteto_workspace_overlaps_authority');
      writeFileSync(options.profileFile, JSON.stringify(profile));
      symlinkSync(unsafeRoot, join(worktrees, 'registered-products'), 'dir');
      await expect(launchPoteto(requestFile, registered)).rejects.toThrow('poteto_workspace_directory_mismatch');
      expect(existsSync(join(unsafeRoot, job.repo.split('/')[0]))).toBe(false);
      expect(existsSync(modelOutput)).toBe(false);
    }, { registered:'perfectuser21/zenithjoy-skills' });
  });
  it('启动前拒绝与登记、原单路由或远端分支不符的请求', async () => {
    await fixture(async ({ job, requestFile, modelOutput, repo, options, setBinding, getBinding, setRunId }) => {
      const registered = { ...options, registeredTransport: () => repo };
      const base = getBinding();
      for (const update of [{registered_coding:false},{registered_coding:undefined},{repo:'cecelia'},{base_repo:'perfectuser21/cecelia'},{branch:'cp-other'},
        {base_ref:'refs/heads/main'},{base_sha:'a'.repeat(40)},{routing_receipt_id:''},
        {orchestrator:'headed-session'},{work_kind:'coding_review'}]) {
        setBinding({ ...base, ...update });
        await expect(launchPoteto(requestFile, registered)).rejects.toThrow(/binding_mismatch|base_stale/);
      }
      setBinding(base);
      git(repo,'branch','renamed-default');
      git(repo,'switch','-q','renamed-default');
      await expect(launchPoteto(requestFile, registered)).rejects.toThrow('poteto_registered_base_stale');
      git(repo,'config','remote.origin.url','https://github.com/perfectuser21/another-product.git');
      await expect(launchPoteto(requestFile, registered)).rejects.toThrow('poteto_repository_binding_invalid');
      git(repo,'config','remote.origin.url','https://github.com/'+job.repo+'.git');
      setRunId('different');
      await expect(launchPoteto(requestFile, registered)).rejects.toThrow('poteto_brain_binding_mismatch');
      const changeRequest = update => writeFileSync(requestFile, JSON.stringify({ ...job, ...update }));
      for (const identity of [{account_id:'team1'},{machine_id:'other'},{repo:'perfectuser21/other'}]) {
        changeRequest(identity);
        await expect(launchPoteto(requestFile, registered)).rejects.toThrow(/invalid|disabled/);
      }
      expect(existsSync(modelOutput)).toBe(false);
    }, { registered:'perfectuser21/zenithjoy-skills' });
  });
}
