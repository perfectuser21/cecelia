import { createRequire } from 'node:module';
import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { launchPoteto } = require('./coding-poteto.cjs');
const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const shellRunner = 'packages/brain/scripts/codex-bridge/runner.sh';
const authModule = 'packages/brain/scripts/coding-workflow/lib/codex-auth.mjs';
const workspaceLock = '.claude/skills/.skills-source.json';
const sum = bytes => createHash('sha256').update(bytes).digest('hex');
const toonflowTokens = [
  'ghs_fixtureSingleRepoOpaqueValue987',
  'ghs_12345_fixtureSignedJWTHeader.fixtureClaims.fixtureSignature',
];
const toonflowRepository = { id: 1454083484, full_name: 'perfectuser21/zenithjoy-toonflow' };
const toonflowApp = { app_id: 12345, installation_id: 23456 };
const toonflowPermissions = { contents: 'write', pull_requests: 'write', metadata: 'read' };
const fixtureSkill = 'fixed ship receipt\n';
const fixtureLoader = `
import json, pathlib, subprocess, sys
root, workspace = map(pathlib.Path, sys.argv[1:])
lock = json.loads((workspace / '.claude/skills/.skills-source.json').read_text())
git = ['git', '-C', str(root)]
assert subprocess.check_output(git + ['rev-parse', 'HEAD'], text=True).strip() == lock['revision']
catalog = root / 'distribution/catalog.json'
assert subprocess.check_output(git + ['show', 'HEAD:distribution/catalog.json']) == catalog.read_bytes()
entry = json.loads(catalog.read_text())['profiles']['coding']['files'][0]
target = workspace / '.claude/skills' / entry['path']
target.parent.mkdir(parents=True, exist_ok=True)
target.write_bytes((root / entry['source']).read_bytes())
`;

function configureToonflowApp(profileFile) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
  writeFileSync(profileFile, JSON.stringify({ ...profile, toonflow_github_app: toonflowApp }));
  const keyFile = join(dirname(profileFile), 'toonflow-github-app.pem');
  writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o640 });
  return { publicKey, keyFile };
}

function fakeGitHub({ issued = {}, access = {} } = {}) {
  const brainFetch = globalThis.fetch;
  const requests = [];
  vi.stubGlobal('fetch', async (target, options) => {
    if (typeof target === 'string' && target.startsWith('http://127.0.0.1:')) return brainFetch(target, options);
    const url = new URL(target);
    requests.push({ url, ...options });
    if (url.pathname === '/app/installations/23456/access_tokens') {
      return Response.json({ token: toonflowTokens[0], expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: toonflowPermissions, repository_selection: 'selected', repositories: [toonflowRepository], ...issued });
    }
    if (url.pathname === '/installation/repositories') {
      return Response.json({ total_count: 1, repositories: [toonflowRepository], ...access });
    }
    throw Error('unexpected fixture request');
  });
  return requests;
}

async function fixture(run, { workspace = false, toonflow = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'poteto-production-launcher-')));
  const release = join(root,'release'), repo = join(root,'implementation'), worktrees = join(root,'worktrees');
  const account = join(root,'auth'), skills = join(root,'skills'), home = join(root,'home'), config = join(root,'authority');
  const job = { task_id:randomUUID(), run_id:randomUUID(), request_nonce:randomUUID(),
    account_id:workspace || toonflow ? 'team6' : 'team1', branch:'cp-poteto-launcher',
    repo:toonflow ? 'perfectuser21/zenithjoy-toonflow' : workspace ? 'perfectuser21/zenithjoy-workspace' : 'perfectuser21/cecelia', machine_id:'us-mac-m4' };
  const runDir = join(root,'state',job.task_id,job.run_id), requestFile = join(runDir,'request.json');
  const modelOutput=join(repo,'model.json');
  const done = () => existsSync(modelOutput);
  const select = {playbook:'bug-fix', source_revision:'a'.repeat(40)};
  let currentRunId=job.run_id;
  let task = { task_type: 'codex_dev', executor_kind: 'external-worker', claimed_by: 'brain-tick-7' };
  let binding = { base_repo: job.repo, branch: job.branch };
  const brain = createServer((_req,res)=>{
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({id:job.task_id, status:done()?'completed':'in_progress', ...task,
      payload:{current_run_id:currentRunId,...binding}, description:'保留原任务执行',
      result:{coding_pathway_selection:select,coding_pathway_verification:{...select,task_id:job.task_id,verdict:'pass'}}}));
  });
  try {
    for (const folder of [release,repo,worktrees,account,skills,home,config,runDir]) mkdirSync(folder,{mode:0o700,recursive:true});
    const files = {
      [shellRunner]:readFileSync(join(source,shellRunner)), [authModule]:readFileSync(join(source,authModule)),
      '.skills-source.json':'{}',
      'scripts/skills-source.py':'# launcher fixture\n',
      'scripts/ensure-skills-source.sh': `set -e\ntest "$SKILLS_SOURCE_DIR" = ${JSON.stringify(skills)}\nmkdir -p "$1/.claude/skills/dev"\necho "固定开发方法" > "$1/.claude/skills/dev/SKILL.md"\n`,
    };
    for (const [file,bytes] of Object.entries(files)) {
      const target=join(release,file);
      mkdirSync(dirname(target),{recursive:true});writeFileSync(target,bytes);
    }
    const git = (cwd,args) => execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
    git(release,['init','-q']);
    git(release,['add','.']);
    git(release,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','-qm','fixture']);
    const commit=git(release,['rev-parse','HEAD']);
    git(repo,['init','-q','-b', toonflow ? 'master' : 'main']);
    let skillsRevision;
    if (workspace) {
      git(skills,['init','-q','-b','main']);
      mkdirSync(join(skills,'distribution'));
      mkdirSync(join(skills,'engine-ship'));
      writeFileSync(join(skills,'distribution','skills_source.py'), fixtureLoader);
      writeFileSync(join(skills,'distribution','catalog.json'), JSON.stringify({version: 1, profiles:{coding:{files:[
        { path:'engine-ship/SKILL.md', source:'engine-ship/SKILL.md', mode:'100644', sha256:sum(fixtureSkill) },
      ]}}}));
      writeFileSync(join(skills,'engine-ship','SKILL.md'), fixtureSkill);
      writeFileSync(join(skills,'unrelated-private.md'), 'must not become readable to the model');
      git(skills,['add','.']);
      git(skills,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','-qm','pinned skills']);
      skillsRevision = git(skills,['rev-parse','HEAD']);
      mkdirSync(dirname(join(repo,workspaceLock)),{recursive:true});
      writeFileSync(join(repo,workspaceLock), JSON.stringify({version:1, repository:'perfectuser21/zenithjoy-skills',
        revision:skillsRevision, profile:'coding', loader_sha256:sum(fixtureLoader)}));
      writeFileSync(join(repo,'.skills-source.json'),JSON.stringify({profile:'unrelated',revision:'0'.repeat(40)}));
      git(repo,['add','.']);
    }
    git(repo,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','--allow-empty','-qm','workspace fixture']);
    git(repo,['remote','add','origin',`https://github.com/${job.repo}.git`]);
    if (toonflow) {
      binding = { ...binding, repo: 'zenithjoy-toonflow', base_ref: 'refs/heads/master',
        base_sha: git(repo, ['rev-parse', 'HEAD']), map_scope: ['toonflow_managed_coding'] };
    }
    const cli=join(config,'codex-fixture');
    writeFileSync(cli, `#!${process.execPath}
const args = process.argv.slice(2);
const shellPolicy = args.find(arg=>arg.startsWith('shell_environment_policy='));
const keys = shellPolicy ? JSON.parse(shellPolicy.match(/"include_only"=(\\[.*?\\])/)[1]) : [];
const env = Object.fromEntries(keys.filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
const skillsSource = env.CODING_SKILLS_SOURCE_DIR;
const bootstrap = skillsSource && require('node:child_process').spawnSync('python3',
  [skillsSource+'/distribution/skills_source.py',skillsSource,process.cwd()],{env});
const report = { cwd:process.cwd(), args, credentialsForwarded:!!process.env.OPENAI_API_KEY,
  githubAuthorized:process.env.GH_TOKEN==='fixture-github-credential', gitHelper:process.env.GIT_CONFIG_VALUE_1,
  toonflowGitHubAuthorized:${JSON.stringify(toonflowTokens)}.includes(env.GH_TOKEN), githubConfig:env.GH_CONFIG_DIR,
  appAuthorityForwarded:Object.keys(process.env).some(key=>/GITHUB_APP|INSTALLATION_ID/.test(key)),
  workspaceManaged:process.env.POTETO_WORKSPACE_MANAGED, skillsSource, bootstrapStatus:bootstrap?.status };
require('node:fs').writeFileSync(${JSON.stringify(modelOutput)}, JSON.stringify(report));
if (process.env.GH_TOKEN) console.log(process.env.GH_TOKEN);
`, { mode: 0o500 });
    writeFileSync(join(account,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'synthetic-fixture-key'}),{mode:0o600});
    writeFileSync(requestFile,JSON.stringify(job),{mode:0o600});
    await new Promise(r=>brain.listen(0,'127.0.0.1',r));
    const profileFile=join(config,'profile.json');
    writeFileSync(profileFile,JSON.stringify({release_repo:release,release_commit:commit,skills_repo:skills,
      home,codex:cli,model:'fixture-model',worktree_root:worktrees,brain_url:`http://127.0.0.1:${brain.address().port}`,
      ...(toonflow ? {toonflow_coding:true} : {}),
      repositories:{[job.repo]:repo},accounts:{[job.account_id]:{mode:'api-only',home:account}}}),{mode:0o600});
    await run({requestFile,repo,options:{profileFile,profileUid:process.getuid()},modelOutput,worktrees,job,skills,skillsRevision,
      setPilot(value) {
        const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
        profile.workspace_pilot = value;
        writeFileSync(profileFile, JSON.stringify(profile));
      },
      setManaged(value) {
        const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
        profile.workspace_coding = value;
        writeFileSync(profileFile, JSON.stringify(profile));
      },
      setWorkspaceSkills(value) {
        const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
        writeFileSync(profileFile, JSON.stringify({ ...profile, workspace_skills_repo: value }));
      },
      separateWorkspaceSkills() {
        const checkout = join(root, 'workspace-skills');
        git(root, ['clone', '-q', '--no-local', skills, checkout]);
        git(checkout, ['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid',
          'commit','--allow-empty','-qm','separate Workspace revision']);
        const revision = git(checkout, ['rev-parse', 'HEAD']);
        const lockPath = join(repo, workspaceLock);
        const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
        writeFileSync(lockPath, JSON.stringify({ ...lock, revision }));
        git(repo, ['add', '--', workspaceLock]);
        git(repo, ['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid',
          'commit','-qm','distinct Workspace lock']);
        return { checkout, revision };
      },
      setBinding(value) { binding = value; },
      setTask(value) { task = value; },
      useBareSkills() {
        const bare = join(root, 'bare-skills');
        git(skills,['clone','--bare',skills,bare]);
        const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
        profile.skills_repo = bare;
        writeFileSync(profileFile, JSON.stringify(profile));
      },
      changeSkillsRevision() {
        git(skills,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid',
          'commit','--allow-empty','-qm','wrong central revision']);
      },
      invalidateCodingLock() {
        writeFileSync(join(repo, workspaceLock), JSON.stringify({ version: 1, repository: 'perfectuser21/zenithjoy-skills',
          profile: 'coding', revision: skillsRevision.slice(0, 12), loader_sha256: sum(fixtureLoader) }));
        git(repo,['add','--',workspaceLock]);
        git(repo,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','-qm','invalid lock']);
      },
      setRunId(value){currentRunId=value;}});
  } finally {
    brain.closeAllConnections();
    await new Promise(r=>brain.close(r));
    rmSync(root,{recursive:true,force:true});
  }
}

describe('正式 Poteto Launcher',()=>{
  it('Toonflow 缺少专用 GitHub App 绑定时，拒绝，并且不会准备工作树或回退父进程令牌', async () => {
    vi.stubEnv('GH_TOKEN', 'fixture-github-credential');
    try {
      await fixture(async ({ requestFile, options, modelOutput, worktrees, repo, job }) => {
        const product = join(worktrees, 'toonflow-managed');
        mkdirSync(product);
        // An existing mismatched checkout prevents the baseline from making a real GitHub call.
        symlinkSync(repo, join(product, job.task_id));
        await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_toonflow_github_app_unconfigured');
        expect(existsSync(modelOutput)).toBe(false);
      }, { toonflow: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([['旧格式', toonflowTokens[0]], ['无状态格式', toonflowTokens[1]]])('Toonflow 只传入单仓安装令牌（%s）', async (_format, token) => {
    vi.stubEnv('GH_TOKEN', 'fixture-github-credential');
    try {
      const requests = fakeGitHub({ issued: { token } });
      await fixture(async ({ requestFile, options, modelOutput, repo, worktrees }) => {
        const { publicKey, keyFile } = configureToonflowApp(options.profileFile);
        const prepareProduct = vi.fn(() => ({ root: worktrees, repository: repo }));
        expect(await launchPoteto(requestFile, { ...options, prepareProduct })).toBe(0);
        expect(prepareProduct).toHaveBeenCalledOnce();

        expect(requests.map(({ url, method, redirect }) => [url.href, method, redirect])).toEqual([
          ['https://api.github.com/app/installations/23456/access_tokens', 'POST', 'error'],
          ['https://api.github.com/installation/repositories?per_page=2', 'GET', 'error'],
        ]);
        const [header, claims, signature] = requests[0].headers.Authorization.replace(/^Bearer /, '').split('.');
        expect(JSON.parse(Buffer.from(header, 'base64url'))).toEqual({ alg: 'RS256', typ: 'JWT' });
        const jwt = JSON.parse(Buffer.from(claims, 'base64url'));
        expect(jwt.iss).toBe('12345');
        expect(jwt.exp - jwt.iat).toBe(330);
        expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
        expect(JSON.parse(requests[0].body)).toEqual({
          repository_ids: [1454083484], permissions: { contents: 'write', pull_requests: 'write' },
        });
        expect(requests[1].headers.Authorization).toBe(`Bearer ${token}`);

        const model = JSON.parse(readFileSync(modelOutput, 'utf8'));
        expect(model.toonflowGitHubAuthorized).toBe(true);
        expect(model.githubAuthorized).toBe(false);
        expect(model.appAuthorityForwarded).toBe(false);
        expect(model.githubConfig).toBe(join(dirname(requestFile), '.poteto-adapter', 'gh-config'));
        expect(model.args.find(arg => arg.startsWith('permissions='))).toContain(`${JSON.stringify(dirname(keyFile))}="deny"`);
        const log = readFileSync(join(dirname(requestFile), 'runner.log'), 'utf8');
        expect(log).not.toContain(token);
        expect(log).not.toContain(signature);
        expect(log).not.toContain('fixture-github-credential');
      }, { toonflow: true });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['额外仓库', { access: { total_count: 2 } }],
    ['仓库名称不匹配', { access: { repositories: [{ ...toonflowRepository, full_name: 'other/repo' }] } }],
    ['仓库 ID 不匹配', { access: { repositories: [{ ...toonflowRepository, id: 1 }] } }],
    ['额外权限', { issued: { permissions: { ...toonflowPermissions, issues: 'write' } } }],
    ['过期令牌', { issued: { expires_at: '2000-01-01T00:00:00.000Z' } }],
    ['非短期令牌', { issued: { expires_at: '2100-01-01T00:00:00.000Z' } }],
    ['全仓令牌', { issued: { repository_selection: 'all' } }],
  ])('Toonflow 拒绝 %s 的 GitHub 身份', async (_label, github) => {
    vi.stubEnv('GH_TOKEN', 'fixture-github-credential');
    try {
      fakeGitHub(github);
      await fixture(async ({ requestFile, options, modelOutput }) => {
        configureToonflowApp(options.profileFile);
        const prepareProduct = vi.fn();
        await expect(launchPoteto(requestFile, { ...options, prepareProduct })).rejects.toThrow('poteto_toonflow_github_app_rejected');
        expect(prepareProduct).not.toHaveBeenCalled();
        expect(existsSync(modelOutput)).toBe(false);
      }, { toonflow: true });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('Toonflow 拒绝其他用户可写的 App 私钥，未向 GitHub 签发', async () => {
    try {
      const requests = fakeGitHub();
      await fixture(async ({ requestFile, options, modelOutput }) => {
        const { keyFile } = configureToonflowApp(options.profileFile);
        chmodSync(keyFile, 0o660);
        await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_toonflow_github_app_unconfigured');
        expect(requests).toHaveLength(0);
        expect(existsSync(modelOutput)).toBe(false);
      }, { toonflow: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('Workspace 常态入口要求正式启用，并校验 Brain 原任务的仓库、分支与受管认领', async () => {
    await fixture(async ({requestFile, options, modelOutput, worktrees, job, setManaged, setPilot, setBinding, setTask}) => {
      setPilot({ task_id: job.task_id, branch: job.branch, expires_at: new Date(Date.now() + 60_000).toISOString() });
      await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_workspace_coding_disabled');
      setManaged(true);
      setBinding({ base_repo: 'perfectuser21/cecelia', branch: job.branch });
      await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_brain_binding_mismatch');
      setBinding({ base_repo: job.repo, branch: 'cp-another-branch' });
      await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_brain_binding_mismatch');
      setBinding({ base_repo: job.repo, branch: job.branch });
      setTask({ task_type: 'codex_dev', executor_kind: 'headed-session', claimed_by: 'fixture' });
      await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_brain_binding_mismatch');
      expect(existsSync(modelOutput)).toBe(false);
      setTask({ task_type: 'codex_dev', executor_kind: 'external-worker', claimed_by: 'brain-tick-7' });
      expect(await launchPoteto(requestFile, options)).toBe(0);
      const model = JSON.parse(readFileSync(modelOutput, 'utf8'));
      expect(model.cwd).toBe(join(worktrees, 'workspace-managed', job.task_id, 'repository'));
      expect(existsSync(join(dirname(requestFile), '.poteto-adapter', '.claude/skills/dev/SKILL.md'))).toBe(true);
      expect(existsSync(join(worktrees,'workspace-managed',job.task_id,'.poteto-adapters'))).toBe(false);
    }, { workspace: true });
  });
  it('执行锁定 Git 提交中的 Runner，按原单结单并给模型隔离权限',async()=>{
    await fixture(async ({requestFile,options,modelOutput,worktrees,job})=>{
      expect(await launchPoteto(requestFile,options)).toBe(0);
      const result=JSON.parse(readFileSync(modelOutput,'utf8'));
      expect(result.credentialsForwarded).toBe(false);
      expect(result.workspaceManaged).toBeUndefined();
      expect(result.args.slice(0,3)).toEqual(['exec','--model','fixture-model']);
      expect(result.args).toContain('forced_login_method="api"');
      expect(result.args).toContain('default_permissions="commander_activity"');
      expect(result.args).not.toContain('danger-full-access');
      expect(result.args.some(value=>value.includes(job.task_id))).toBe(true);
      expect(existsSync(join(worktrees,'.poteto-adapters',job.run_id,'.claude/skills/dev/SKILL.md'))).toBe(true);
    });
  });

  it('Workspace 的合并守卫标志会穿过受限 Codex shell 环境', async () => {
    vi.stubEnv('GH_TOKEN', 'fixture-github-credential');
    try {
      await fixture(async ({ requestFile, options, modelOutput, setManaged, skills, skillsRevision }) => {
        setManaged(true);
        expect(await launchPoteto(requestFile, options)).toBe(0);
        const { workspaceManaged, args, skillsSource, bootstrapStatus, cwd, githubAuthorized } = JSON.parse(readFileSync(modelOutput, 'utf8'));
        expect(workspaceManaged).toBe('1');
        expect(githubAuthorized).toBe(true);
        const shellPolicy = args.find(arg => arg.startsWith('shell_environment_policy='));
        expect(shellPolicy).toContain('"POTETO_WORKSPACE_MANAGED"');
        expect(shellPolicy).not.toContain('"CODEX_MANAGED_ARGS_FILE"');
        expect(shellPolicy).toContain('"CODING_SKILLS_SOURCE_DIR"');
        expect(shellPolicy).not.toContain('"SKILLS_SOURCE_DIR"');
        expect(shellPolicy).not.toContain('"SKILLS_SOURCE_SSH_KEY"');
        const adapter = join(dirname(requestFile), '.poteto-adapter');
        expect(skillsSource).toBe(join(adapter, 'workspace-coding-skills'));
        expect(args.find(arg => arg.startsWith('permissions='))).toContain(`${JSON.stringify(skills)}="deny"`);
        expect(args.find(arg => arg.startsWith('permissions='))).toContain(`${JSON.stringify(adapter)}="read"`);
        expect(bootstrapStatus).toBe(0);
        expect(readFileSync(join(cwd, '.claude/skills/engine-ship/SKILL.md'), 'utf8')).toBe(fixtureSkill);
        expect(existsSync(join(skillsSource, 'unrelated-private.md'))).toBe(false);
        expect(existsSync(join(skillsSource, '.git/objects/info/alternates'))).toBe(false);
        expect(readFileSync(join(skillsSource, '.git/HEAD'), 'utf8').trim()).toBe(skillsRevision);
      }, { workspace: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('中央 Runner 与 Workspace 内层各使用与其锁匹配的不同 checkout', async () => {
    await fixture(async ({ requestFile, options, modelOutput, setManaged, setWorkspaceSkills,
      separateWorkspaceSkills, skills, skillsRevision }) => {
      setManaged(true);
      const { checkout, revision } = separateWorkspaceSkills();
      expect(revision).not.toBe(skillsRevision);
      setWorkspaceSkills(checkout);
      expect(await launchPoteto(requestFile, options)).toBe(0);
      const { args, skillsSource, bootstrapStatus } = JSON.parse(readFileSync(modelOutput, 'utf8'));
      const permissions = args.find(arg => arg.startsWith('permissions='));
      expect(permissions).toContain(`${JSON.stringify(skills)}="deny"`);
      expect(permissions).toContain(`${JSON.stringify(checkout)}="deny"`);
      expect(bootstrapStatus).toBe(0);
      expect(readFileSync(join(skillsSource, '.git/HEAD'), 'utf8').trim()).toBe(revision);
    }, { workspace: true });
  });

  it('Workspace 显式配置不受保护时即使旧默认 checkout 有效也拒绝', async () => {
    await fixture(async ({ requestFile, options, modelOutput, setManaged, setWorkspaceSkills }) => {
      setManaged(true);
      const checkout = join(dirname(options.profileFile), 'unverified-workspace-skills');
      mkdirSync(checkout, { mode: 0o777 });
      setWorkspaceSkills(checkout);
      await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_workspace_skills_source_unverified');
      expect(existsSync(modelOutput)).toBe(false);
    }, { workspace: true });
  });

  it('Cecelia 中央 Runner 不读取 Workspace 专用配置', async () => {
    await fixture(async ({ requestFile, options, modelOutput, setWorkspaceSkills }) => {
      setWorkspaceSkills('fixture-relative-path');
      expect(await launchPoteto(requestFile, options)).toBe(0);
      expect(JSON.parse(readFileSync(modelOutput, 'utf8')).skillsSource).toBeUndefined();
    });
  });

  it('允许受保护配置指定的服务用户所有的独立 Git checkout', async () => {
    await fixture(async ({ requestFile, options, modelOutput, setManaged }) => {
      setManaged(true);
      const authorityUid = process.getuid() + 1;
      const expected = fs.statSync(options.profileFile);
      const fstat = fs.fstatSync;
      const authority = vi.spyOn(fs, 'fstatSync').mockImplementation((...args) => {
        const actual = fstat(...args);
        // Distinct profile authority and service ownership, matching the installed Worker.
        if (actual.ino === expected.ino && actual.dev === expected.dev) actual.uid = authorityUid;
        return actual;
      });
      try {
        expect(await launchPoteto(requestFile, { ...options, profileUid: authorityUid })).toBe(0);
        expect(JSON.parse(readFileSync(modelOutput, 'utf8')).bootstrapStatus).toBe(0);
      } finally {
        authority.mockRestore();
      }
    }, { workspace: true });
  });

  it.each(['wrong revision', 'bare source', 'unprotected source', 'invalid lock'])('拒绝 Workspace %s 且不启动模型', async failure => {
    await fixture(async ({ requestFile, options, setManaged, modelOutput, changeSkillsRevision, useBareSkills,
      invalidateCodingLock, skills }) => {
      setManaged(true);
      if (failure === 'wrong revision') changeSkillsRevision();
      if (failure === 'bare source') useBareSkills();
      if (failure === 'unprotected source') chmodSync(skills, 0o777);
      if (failure === 'invalid lock') invalidateCodingLock();
      await expect(launchPoteto(requestFile, options)).rejects.toThrow(failure === 'invalid lock'
        ? 'poteto_workspace_skills_lock_invalid' : 'poteto_workspace_skills_source_unverified');
      expect(existsSync(modelOutput)).toBe(false);
    }, { workspace: true });
  });

  it('托管编码调用拿到既有 GitHub 授权，验收记录和模型参数中没有凭据正文', async () => {
    const prior = process.env.GH_TOKEN;
    try {
      process.env.GH_TOKEN = 'fixture-github-credential';
      await fixture(async ({requestFile,options,modelOutput})=>{
        expect(await launchPoteto(requestFile,options)).toBe(0);
        const result=JSON.parse(readFileSync(modelOutput,'utf8'));
        expect(result.githubAuthorized).toBe(true);
        expect(result.gitHelper).toBe('!gh auth git-credential');
        const log = readFileSync(join(dirname(requestFile),'runner.log'),'utf8');
        expect(log).toContain('[redacted]');
        expect(log).not.toContain('fixture-github-credential');
        expect(JSON.stringify(result)).not.toContain('fixture-github-credential');
      });
    } finally {
      if (prior === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = prior;
    }
  });

  it('Brain 上运行编号变更时拒绝过期派单',async()=>{
    await fixture(async ({requestFile,options,modelOutput,setRunId})=>{
      setRunId(randomUUID());
      await expect(launchPoteto(requestFile,options)).rejects.toThrow('poteto_brain_binding_mismatch');
      expect(existsSync(modelOutput)).toBe(false);
    });
  });
});
