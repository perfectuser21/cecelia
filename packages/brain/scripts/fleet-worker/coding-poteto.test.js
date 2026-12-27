import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { registeredProductCases } from './coding-poteto-registered.cases.js';
import { fixture, fixtureSkill } from './coding-poteto.fixture.js';

const { launchPoteto } = createRequire(import.meta.url)('./coding-poteto.cjs');

const git = (repo, ...args) => execFileSync('/usr/bin/git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

describe('正式 Poteto Launcher',()=>{
  it('Cecelia 从冻结基线启动并读取该版本的 AGENTS', async () => {
    await fixture(async ({ requestFile, options, modelOutput, repo, worktrees, getBinding, skills, job }) => {
      const shared = git(repo, 'rev-parse', 'HEAD');
      expect(await launchPoteto(requestFile, options)).toBe(0);
      const model = JSON.parse(readFileSync(modelOutput));
      expect(model.rules).toBe('frozen rules');
      expect(model.head).toBe(getBinding().base_sha);
      expect(model.cwd.startsWith(worktrees + '/')).toBe(true);
      expect(model.projectRoot).toBe(model.cwd);
      expect(git(model.cwd, 'branch', '--show-current')).toBe(job.branch);
      const commonDir = git(model.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      expect(commonDir.startsWith(model.worktreeRoot + '/')).toBe(true);
      expect(git(model.cwd, 'rev-parse', '--git-dir')).toContain(commonDir + '/worktrees/');
      expect(git(model.cwd, 'remote', 'get-url', 'origin')).toBe('https://github.com/perfectuser21/cecelia.git');
      const permissions = model.args.find(arg => arg.startsWith('permissions='));
      for (const dir of [repo, skills, dirname(options.profileFile)]) {
        expect(permissions).toContain(JSON.stringify(dir) + '="deny"');
      }
      for (const dir of [model.cwd, model.worktreeRoot]) {
        expect(permissions).toContain(JSON.stringify(dir) + '="write"');
      }
      expect(permissions).not.toContain(JSON.stringify(worktrees) + '="write"');
      expect(readFileSync(join(model.cwd, 'model-write'), 'utf8')).toBe(model.cwd);
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(shared);
      expect(git(repo, 'status', '--porcelain')).toBe('');
      expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toBe('old check-dod-mapping');
    });
  });

  it('缺少服务端范围权威时不启动模型', async () => {
    await fixture(async ({ requestFile, options, modelOutput, setScopeAuthority }) => {
      setScopeAuthority(false);
      expect(await launchPoteto(requestFile, options)).toBe(1);
      expect(existsSync(modelOutput)).toBe(false);
    });
  });

  it('Cecelia 两个任务共用同一旧检出和工作树根时各自隔离写入', async () => {
    await fixture(async first => {
      await fixture(async second => {
        second.setWorkspaceShipping({ repositories: { [second.job.repo]: first.repo }, worktree_root: first.worktrees });
        second.setBinding({ ...second.getBinding(), base_sha: first.getBinding().base_sha });
        const models = await Promise.all([first, second].map(async task => {
          const options = { ...task.options, ceceliaTransport: first.options.ceceliaTransport };
          expect(await launchPoteto(task.requestFile, options)).toBe(0);
          const model = JSON.parse(readFileSync(task.modelOutput));
          expect(model.cwd.startsWith(first.worktrees + '/')).toBe(true);
          expect(model.worktreeRoot.startsWith(first.worktrees + '/')).toBe(true);
          expect(model.head).toBe(first.getBinding().base_sha);
          return model;
        }));
        expect(models[0].worktreeRoot).not.toBe(models[1].worktreeRoot);
        for (const model of models) {
          expect(readFileSync(join(model.cwd, 'model-write'), 'utf8')).toBe(model.cwd);
        }
        expect(git(first.repo, 'status', '--porcelain')).toBe('');
      });
    });
  });

  it('Cecelia 在启动前拒绝原单执行权、仓库、分支和冻结提交错误', async () => {
    await fixture(async ({requestFile, options, repo, getBinding, setBinding, setTask, modelOutput}) => {
      const binding = getBinding();
      const task = { task_type: 'codex_dev', executor_kind: 'external-worker', claimed_by: 'brain-tick-7' };
      const rejected = async (reason = /binding_mismatch|base_stale|base_invalid/) => {
        await expect(launchPoteto(requestFile, options)).rejects.toThrow(reason);
        expect(existsSync(modelOutput)).toBe(false);
      };
      for (const change of [{ task_type: 'dev' }, { executor_kind: 'headed-session' }, { claimed_by: '' },
        { status: 'queued' }, { id: randomUUID() }]) {
        setTask({ ...task, ...change });
        await rejected();
      }
      setTask(task);
      for (const change of [{ repo: 'another' }, { base_repo: 'perfectuser21/another' },
        { branch: 'cp-other' }, { base_ref: 'refs/heads/other' }, { routing_receipt_id: '' },
        { work_kind: 'coding_review' }, { orchestrator: 'headed-session' },
        { base_sha: undefined }, { base_sha: 'abc' }, { base_sha: 'f'.repeat(40) }]) {
        setBinding({ ...binding, ...change });
        await rejected();
      }
      setBinding(binding);
      git(repo, 'remote', 'set-url', 'origin', 'https://github.com/perfectuser21/another.git');
      await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_repository_binding_invalid');
      expect(existsSync(modelOutput)).toBe(false);
    });
  });

  it('从 Brain 原单选择模型与强度并传给真实命令', async () => {
    await fixture(async ({ requestFile, options, modelOutput, getBinding, setBinding }) => {
      setBinding({ ...getBinding(), model: 'gpt-6.1-terra', reasoning_effort: 'high' });
      await launchPoteto(requestFile, options);
      const args = JSON.parse(readFileSync(modelOutput, 'utf8')).args;
      expect(args[args.indexOf('--model') + 1]).toBe('gpt-6.1-terra');
      expect(args).toContain('model_reasoning_effort="high"');
      expect(readFileSync(join(dirname(requestFile), 'runner.log'), 'utf8')).toContain('推理强度: high');
    });
  });
  it('默认 Terra medium，拒绝注入和未经授权的模型', async () => {
    await fixture(async ({ requestFile, options, modelOutput }) => {
      await launchPoteto(requestFile, options);
      const args = JSON.parse(readFileSync(modelOutput, 'utf8')).args;
      expect(args[args.indexOf('--model') + 1]).toBe('gpt-6.1-terra');
      expect(args).toContain('model_reasoning_effort="medium"');
    });
    for (const patch of [{ model: 'gpt-6-astra' }, { reasoning_effort: 'high"\nmodel="gpt-6-astra' }]) {
      await fixture(async ({ requestFile, options, modelOutput, getBinding, setBinding }) => {
        setBinding({ ...getBinding(), ...patch });
        await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_model_selection_invalid');
        expect(existsSync(modelOutput)).toBe(false);
      });
    }
  });
  it('受保护配置按任务类型选择强度且原单选择优先', async () => {
    await fixture(async ({ requestFile, options, modelOutput, setWorkspaceShipping }) => {
      setWorkspaceShipping({ task_reasoning_effort: { codex_dev: 'xhigh' } });
      await launchPoteto(requestFile, options);
      expect(JSON.parse(readFileSync(modelOutput, 'utf8')).args).toContain('model_reasoning_effort="xhigh"');
    });
  });
  it('原单强度优先且非法类型配置拒绝启动', async () => {
    await fixture(async ({ requestFile, options, modelOutput, getBinding, setBinding, setWorkspaceShipping }) => {
      setWorkspaceShipping({ model: undefined, task_reasoning_effort: { codex_dev: 'xhigh' } });
      setBinding({ ...getBinding(), reasoning_effort: 'high' });
      await launchPoteto(requestFile, options);
      expect(JSON.parse(readFileSync(modelOutput, 'utf8')).args).toContain('model_reasoning_effort="high"');
    });
    await fixture(async ({ requestFile, options, modelOutput, setWorkspaceShipping }) => {
      setWorkspaceShipping({ task_reasoning_effort: { codex_dev: 'high\nmodel=other' } });
      await expect(launchPoteto(requestFile, options)).rejects.toThrow('poteto_reasoning_configuration_invalid');
      expect(existsSync(modelOutput)).toBe(false);
    });
  });
  it.each(['model_not_in_accessible_catalog', 'Quota exceeded'])('受管失败 %s 时不切换模型或账号', async error => {
    await fixture(async ({ requestFile, options, setWorkspaceShipping }) => {
      const cli = join(dirname(requestFile), 'unavailable-codex');
      const calls = join(dirname(requestFile), 'model-calls');
      fs.writeFileSync(cli, `#!/bin/bash\nprintf '%s\\n' "$1 $2 $3" >> ${JSON.stringify(calls)}\nprintf '%s\\n' '${JSON.stringify({ type: 'error', message: error })}'\nexit 1\n`, { mode: 0o500 });
      setWorkspaceShipping({ codex: cli });
      expect(await launchPoteto(requestFile, options)).toBe(1);
      const rows = readFileSync(calls, 'utf8').trim().split('\n');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toContain('--model gpt-6.1-terra');
    });
  });
  it('旧固定启动器加载新 runner 时从绑定原单读取模型和强度', async () => {
    const filename = join(dirname(fileURLToPath(import.meta.url)), 'coding-poteto.cjs');
    const source = execFileSync('git', ['show', 'ecbcd50c:packages/brain/scripts/fleet-worker/coding-poteto.cjs'], { encoding: 'utf8' });
    const legacy = new Module(filename);
    legacy.filename = filename;
    legacy.paths = Module._nodeModulePaths(dirname(filename));
    legacy._compile(source, filename);
    await fixture(async ({ requestFile, options, modelOutput, getBinding, setBinding, setWorkspaceShipping }) => {
      setWorkspaceShipping({ model: 'gpt-6.1-terra' });
      setBinding({ ...getBinding(), model: 'gpt-6.1-terra', reasoning_effort: 'xhigh' });
      await legacy.exports.launchPoteto(requestFile, options);
      const args = JSON.parse(readFileSync(modelOutput, 'utf8')).args;
      expect(args[args.indexOf('--model') + 1]).toBe('gpt-6.1-terra');
      expect(args).toContain('model_reasoning_effort="xhigh"');
    });
    await fixture(async ({ requestFile, options, modelOutput, setWorkspaceShipping }) => {
      setWorkspaceShipping({ model: 'old-fixture-model' });
      await legacy.exports.launchPoteto(requestFile, options);
      const args = JSON.parse(readFileSync(modelOutput, 'utf8')).args;
      expect(args[args.indexOf('--model') + 1]).toBe('gpt-6.1-terra');
      expect(args).toContain('model_reasoning_effort=\"medium\"');
    });
    for (const patch of [{ model: 'unapproved-fixture' }, { model: null }, { reasoning_effort: false }]) {
      await fixture(async ({ requestFile, options, modelOutput, getBinding, setBinding, setWorkspaceShipping }) => {
        setWorkspaceShipping({ model: 'gpt-6.1-terra' });
        setBinding({ ...getBinding(), ...patch });
        expect(await legacy.exports.launchPoteto(requestFile, options)).toBe(1);
        expect(existsSync(modelOutput)).toBe(false);
      });
    }
  });
  it('旧固定启动器实际加载三份原脚本并恢复核准字节', async () => {
    const filename=join(dirname(fileURLToPath(import.meta.url)),'coding-poteto.cjs');
    const legacy=new Module(filename);legacy.filename=filename;legacy.paths=Module._nodeModulePaths(dirname(filename));
    legacy._compile(execFileSync('git',['show','ecbcd50c:packages/brain/scripts/fleet-worker/coding-poteto.cjs'],{encoding:'utf8'}),filename);
    await fixture(async ({requestFile,release,options,modelOutput,worktrees,job,getBinding,setWorkspaceResume,getResumeReads}) => {
      const oldRun=randomUUID(), base=getBinding().base_sha, scope=getBinding().director_coding_scope;
      const oldRoot=join(worktrees,'registered-products','perfectuser21','cecelia',job.task_id,oldRun);
      const old=join(oldRoot,'repository'), state=join(dirname(dirname(requestFile)),oldRun);
      fs.mkdirSync(oldRoot,{recursive:true});fs.mkdirSync(state,{recursive:true});
      execFileSync('/usr/bin/git',['clone','-q','--no-local',options.ceceliaTransport('https://github.com/perfectuser21/cecelia.git'),old]);
      git(old,'checkout','-qb',job.branch,base);git(old,'remote','set-url','origin','https://github.com/perfectuser21/cecelia.git');
      const relative=scope.exact_paths[0], approved='已核准的旧工作区修改\n';fs.writeFileSync(join(old,relative),approved);
      fs.writeFileSync(join(state,'request.json'),JSON.stringify({...job,run_id:oldRun}));
      fs.writeFileSync(join(state,'state.json'),JSON.stringify({status:'exited'}));
      fs.writeFileSync(join(state,'submitted.json'),JSON.stringify({run_id:oldRun,supervisor_pid:2147483647}));
      setWorkspaceResume({schema_version:'managed-workspace-resume/v1',task_id:job.task_id,old_run_id:oldRun,new_run_id:job.run_id,
        old_machine_id:job.machine_id,old_account_id:job.account_id,claimed_by:'brain-tick-7',claim_epoch:'fixture-epoch',
        repo:job.repo,branch:job.branch,base_sha:base,scope,files:[{path:relative,mode:'100644',sha256:createHash('sha256').update(approved).digest('hex')}]});
      expect(await legacy.exports.launchPoteto(requestFile,options)).toBe(1);
      const current=join(worktrees,'registered-products','perfectuser21','cecelia',job.task_id,job.run_id,'repository');
      expect(fs.readFileSync(join(current,relative),'utf8')).toBe(approved);expect(fs.readFileSync(join(old,relative),'utf8')).toBe(approved);
      expect(getResumeReads()).toBe(3);expect(existsSync(modelOutput)).toBe(false);
      expect(fs.readFileSync(join(dirname(requestFile),'runner.log'),'utf8')).toContain('coding_managed_hook_unavailable');
      const adapter=join(dirname(requestFile),'.poteto-adapter');
      for(const file of ['runner.sh','coding-skill.sh','managed-usage.sh']) {
        const rel='packages/brain/scripts/codex-bridge/'+file;
        expect(fs.readFileSync(join(adapter,rel))).toEqual(fs.readFileSync(join(release,rel)));
      }
    },{scoped:true,realRunner:true});
  });
  it('ecbcd50c 启动器在本地 Git 远端续接已提交 PR', async () => {
    const filename=join(dirname(fileURLToPath(import.meta.url)),'coding-poteto.cjs');
    const legacy=new Module(filename);legacy.filename=filename;legacy.paths=Module._nodeModulePaths(dirname(filename));
    legacy._compile(execFileSync('git',['show','ecbcd50c:packages/brain/scripts/fleet-worker/coding-poteto.cjs'],{encoding:'utf8'}),filename);
    await fixture(async ({requestFile,release,options,modelOutput,worktrees,job,getBinding,setWorkspaceResume,getResumeReads,setWorkspaceShipping}) => {
      const oldRun=randomUUID(), base=getBinding().base_sha, scope=getBinding().director_coding_scope;
      const oldRoot=join(worktrees,'registered-products','perfectuser21','cecelia',job.task_id,oldRun);
      const old=join(oldRoot,'repository'), state=join(dirname(dirname(requestFile)),oldRun);
      fs.mkdirSync(oldRoot,{recursive:true});fs.mkdirSync(state,{recursive:true});
      execFileSync('/usr/bin/git',['clone','-q','--no-local',options.ceceliaTransport('https://github.com/perfectuser21/cecelia.git'),old]);
      git(old,'checkout','-qb',job.branch,base);git(old,'remote','set-url','origin','https://github.com/perfectuser21/cecelia.git');
      const relative=scope.exact_paths[0], approved='PR 已提交内容\n';fs.writeFileSync(join(old,relative),approved);
      git(old,'add','--',relative);execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',old,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','candidate']);
      const head=git(old,'rev-parse','HEAD'),main=git(old,'rev-parse','main'),merge=git(old,'merge-base',main,head);
      fs.writeFileSync(join(state,'request.json'),JSON.stringify({...job,run_id:oldRun}));fs.writeFileSync(join(state,'state.json'),'{"status":"exited"}');
      fs.writeFileSync(join(state,'submitted.json'),JSON.stringify({run_id:oldRun,supervisor_pid:2147483647}));
      setWorkspaceResume({schema_version:'managed-workspace-resume/v2',task_id:job.task_id,old_run_id:oldRun,new_run_id:job.run_id,
        old_machine_id:job.machine_id,old_account_id:job.account_id,claimed_by:'brain-tick-7',claim_epoch:'fixture-epoch',repo:job.repo,branch:job.branch,base_sha:base,scope,files:[],
        review_evidence:{workspace_clean:true},pr:{repo:job.repo,branch:job.branch,base,number:42,url:`https://github.com/${job.repo}/pull/42`,head,main,merge_base:merge,files:[{path:relative,status:'modified'}]}});
      // 离线夹具仅替换抓取目的地；Git、launcher 及恢复逻辑均为真实入口。
      const usage=join(release,'packages/brain/scripts/codex-bridge/managed-usage.sh');let text=fs.readFileSync(usage,'utf8');
      const needle="'--',`https://github.com/${m.repo}.git`";expect(text).toContain(needle);text=text.replace(needle,"'--',"+JSON.stringify(old));fs.writeFileSync(usage,text);
      execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',release,'add','--','packages/brain/scripts/codex-bridge/managed-usage.sh']);
      execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',release,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','offline transport']);
      setWorkspaceShipping({release_commit:git(release,'rev-parse','HEAD')});
      expect(await legacy.exports.launchPoteto(requestFile,options)).toBe(1);
      const current=join(worktrees,'registered-products','perfectuser21','cecelia',job.task_id,job.run_id,'repository');
      expect(git(current,'rev-parse','HEAD')).toBe(head);expect(fs.readFileSync(join(current,relative),'utf8')).toBe(approved);
      expect(git(old,'rev-parse','HEAD')).toBe(head);expect(fs.readFileSync(join(old,relative),'utf8')).toBe(approved);
      expect(getResumeReads()).toBe(4);expect(existsSync(modelOutput)).toBe(false);
      expect(fs.readFileSync(join(dirname(requestFile),'runner.log'),'utf8')).toContain('coding_managed_hook_unavailable');
      const adapter=join(dirname(requestFile),'.poteto-adapter');for(const file of ['runner.sh','coding-skill.sh','managed-usage.sh']) {
        const rel='packages/brain/scripts/codex-bridge/'+file;expect(fs.readFileSync(join(adapter,rel))).toEqual(fs.readFileSync(join(release,rel)));
      }
    },{scoped:true,realRunner:true});
  });
  it.each([['current', true], ['legacy', true], ['current', false], ['legacy', false]])('受限 %s 启动器（范围绑定：%s）为原版剧本准备只读镜像和私有临时目录', async (version, scoped) => {
    let launch = launchPoteto;
    if (version === 'legacy') {
      const filename = join(dirname(fileURLToPath(import.meta.url)), 'coding-poteto.cjs');
      const source = execFileSync('git', ['show', 'ecbcd50c:packages/brain/scripts/fleet-worker/coding-poteto.cjs'], {encoding:'utf8'});
      const legacy = new Module(filename); legacy.filename = filename; legacy.paths = Module._nodeModulePaths(dirname(filename));
      legacy._compile(source, filename); launch = legacy.exports.launchPoteto;
    }
    await fixture(async ({requestFile,options,modelOutput}) => {
      expect(await launch(requestFile,options)).toBe(0);
      const model = JSON.parse(readFileSync(modelOutput,'utf8'));
      expect(model.args).toContain(`shell_environment_policy.set.TMPDIR=${JSON.stringify(join(model.worktreeRoot,'.scope-tmp'))}`);
      expect(model.args).toContainEqual(expect.stringMatching(/^shell_environment_policy\.set\.PATH=/));
      expect(model.args).toContainEqual(expect.stringMatching(/^shell_environment_policy\.set\.SHELL=/));
      expect(model.args.at(-1)).toContain('cursor-team-kit/skills/deslop/SKILL.md');
      const adapter = join(dirname(requestFile),'.poteto-adapter');
      const source = join(adapter,'.pstack-home/.local/share/pstack-upstream-20261108');
      expect(execFileSync('git',['-C',source,'show','FETCH_HEAD:cursor-team-kit/skills/deslop/SKILL.md'],{encoding:'utf8'})).toBe('fixture original');
      if (scoped) expect(model.args.some(arg=>arg.startsWith('permissions=') && arg.includes('":read-only"'))).toBe(true);
    }, {scoped});
  });
  registeredProductCases(fixture, launchPoteto);
  it('Toonflow 正式 Shell 首轮使用产品锁的 dev、ship 和 Watchdog，子 shell 能验证隔离源', async () => {
    await fixture(async ({requestFile,options,repo,worktrees,modelOutput,skills,skillFiles}) => {
      const prepareProduct = () => ({ root:worktrees, repository:repo });
      expect(await launchPoteto(requestFile,{...options,prepareProduct})).toBe(0);
      const model = JSON.parse(readFileSync(modelOutput,'utf8'));
      expect(model.chosen).toEqual(skillFiles.map(file => 'toonflow-locked ' + file));
      expect(model.skillsSource).toBe(join(dirname(requestFile),'.poteto-adapter','toonflow-coding-skills'));
      expect(model.bootstrapStatus).toBe(0);
      expect(model.args.join(' ')).toContain(skills);
      expect(model.args.at(-1)).toContain('Poteto Mode');
      expect(model.args.at(-1)).not.toMatch(/双版实测|独立评审|dod_evidence/);
      expect(model.args.at(-1)).not.toMatch(/独立签名|independent_e2e/);
      expect(model.workspaceManaged).toBeUndefined();
    },{toonflow:true});
  });

  it.each([['workspace', 'old'], ['workspace', 'new'], ['toonflow', 'old'], ['toonflow', 'new']])(
    '%s 从并存的发行中准备原任务锁定的 %s 版本', async (product, fixed) => {
      const toonflow = product === 'toonflow';
      await fixture(async ({ requestFile, options, repo, worktrees, modelOutput, setManaged, setWorkspaceSkills,
        setWorkspaceShipping, setToonflowSkills, createPinnedSkillsFamily }) => {
        const pinned = createPinnedSkillsFamily({ fixed });
        if (toonflow) setToonflowSkills(pinned.old);
        else {
          setManaged(true);
          setWorkspaceShipping({ workspace_shipping_proof: true });
          setWorkspaceSkills(pinned.old);
        }
        const prepareProduct = () => ({ root: worktrees, repository: repo });
        expect(await launchPoteto(requestFile, { ...options, prepareProduct })).toBe(0);
        const model = JSON.parse(readFileSync(modelOutput));
        const expected = fixed === 'old' ? pinned.oldRevision : pinned.revision;
        const source = fixed === 'old' ? pinned.old : pinned.selected;
        expect(model.bootstrapStatus).toBe(0);
        expect(readFileSync(join(model.skillsSource, '.git/HEAD'), 'utf8').trim()).toBe(expected);
        expect(model.args.find(arg => arg.startsWith('permissions='))).toContain(`${JSON.stringify(source)}="deny"`);
        for (const [checkout, revision] of [[pinned.old, pinned.oldRevision], [pinned.selected, pinned.revision]]) {
          expect(execFileSync('/usr/bin/git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())
            .toBe(revision);
        }
      }, { toonflow, workspace: !toonflow });
    });


  it.each(['missing', 'symlink', 'writable', 'family-writable', 'wrong-head', 'corrupt-catalog'])('拒绝不完整或失实的已命名发行 (%s)', async (alternate) => {
    await fixture(async ({ requestFile, options, repo, worktrees, modelOutput, setManaged, setWorkspaceSkills,
      createPinnedSkillsFamily }) => {
      const pinned = createPinnedSkillsFamily({ alternate });
      setManaged(true);
      setWorkspaceSkills(pinned.old);
      const prepareProduct = () => ({ root: worktrees, repository: repo });
      await expect(launchPoteto(requestFile, { ...options, prepareProduct }))
        .rejects.toThrow('poteto_workspace_skills_source_unverified');
      expect(existsSync(modelOutput)).toBe(false);
    }, { workspace: true });
  });

  it('Toonflow 技能源与产品固定提交不符时在启动模型前拒绝', async () => {
    await fixture(async ({requestFile,options,repo,worktrees,modelOutput,setToonflowSkills,skills}) => {
      setToonflowSkills(skills);
      const prepareProduct = () => ({ root:worktrees, repository:repo });
      await expect(launchPoteto(requestFile,{...options,prepareProduct})).rejects.toThrow('poteto_toonflow_skills_source_unverified');
      expect(existsSync(modelOutput)).toBe(false);
    },{toonflow:true});
  });
  it('Toonflow 无需 App 即沿用普通 Worker 的 GitHub 令牌和 master 源身份', async () => {
    vi.stubEnv('GH_TOKEN', 'fixture-github-credential');
    vi.stubEnv('UNRELATED_SECRET', 'non-forwarded-fixture-value');
    try {
      const brainFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (target, options) => {
        expect(target).toMatch(/^http:\/\/127\.0\.0\.1:[0-9]+\/api\/brain\/tasks\//);
        return brainFetch(target, options);
      });
      await fixture(async ({ requestFile, options, modelOutput, repo, worktrees, job }) => {
        const baseSha = execFileSync('/usr/bin/git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
        const prepareProduct = vi.fn(() => ({ root: worktrees, repository: repo }));
        expect(await launchPoteto(requestFile, { ...options, prepareProduct })).toBe(0);
        expect(prepareProduct).toHaveBeenCalledOnce();
        expect(prepareProduct).toHaveBeenCalledWith(worktrees, repo,
          'https://github.com/perfectuser21/zenithjoy-toonflow.git', job.task_id, { branch: 'master', sha: baseSha });
        const model = JSON.parse(readFileSync(modelOutput, 'utf8'));
        expect(model).toMatchObject({ githubAuthorized: true, shellGithubAuthorized: true,
          unrelatedForwarded: false, gitHelper: '!gh auth git-credential' });
        expect(JSON.stringify(model)).not.toContain('fixture-github-credential');
        const log = readFileSync(join(dirname(requestFile), 'runner.log'), 'utf8');
        expect(log).toContain('[redacted]');
        expect(log).not.toContain('fixture-github-credential');
      }, { toonflow: true });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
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
    await fixture(async ({requestFile,options,modelOutput,job})=>{
      expect(await launchPoteto(requestFile,options)).toBe(0);
      const result=JSON.parse(readFileSync(modelOutput,'utf8'));
      expect(result.credentialsForwarded).toBe(false);
      expect(result.workspaceManaged).toBeUndefined();
      expect(result.args.slice(0,3)).toEqual(['exec','--model','gpt-6.1-terra']);
      expect(result.args).toContain('forced_login_method="api"');
      expect(result.args).toContain('default_permissions="commander_activity"');
      expect(result.args).not.toContain('danger-full-access');
      expect(result.args.some(value=>value.includes(job.task_id))).toBe(true);
      expect(existsSync(join(dirname(requestFile),'.poteto-adapter','.claude/skills/dev/SKILL.md'))).toBe(true);
    });
  });

  it('受保护的 Workspace 单仓配置可授权不同普通任务，无需逐任务白名单', async () => {
    const taskIds = new Set();
    for (let attempt = 0; attempt < 2; attempt++) {
      await fixture(async ({ requestFile, options, modelOutput, job, setManaged, setWorkspaceShipping, setBinding, repo }) => {
        setManaged(true);
        setWorkspaceShipping({ workspace_shipping_proof: true });
        const base = execFileSync('/usr/bin/git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
        setBinding({ base_repo: job.repo, branch: job.branch, base_sha: base });
        taskIds.add(job.task_id);
        expect(await launchPoteto(requestFile, options)).toBe(0);
        const report = JSON.parse(readFileSync(modelOutput, 'utf8'));
        expect(report.args).toContain('--output-last-message');
        expect(report.args.at(-1)).toContain(`"task_id":"${job.task_id}","run_id":"${job.run_id}"`);
        expect(report.args.at(-1)).toContain('"repo":"perfectuser21/zenithjoy-workspace"');
      }, { workspace: true });
    }
    expect(taskIds.size).toBe(2);
  });

  it('Workspace 正式交付拒绝 Worker 的 checkout 与原单固定基线不同', async () => {
    await fixture(async ({ requestFile, options, modelOutput, job, repo, setManaged, setWorkspaceShipping, setBinding }) => {
      setManaged(true);
      setWorkspaceShipping({ workspace_shipping_proof: true });
      setBinding({ base_repo: job.repo, branch: job.branch, base_sha: 'b'.repeat(40) });
      const prepareProduct = () => ({ root: repo, repository: repo });
      await expect(launchPoteto(requestFile, { ...options, prepareProduct })).rejects.toThrow('poteto_workspace_base_stale');
      expect(existsSync(modelOutput)).toBe(false);
    }, { workspace: true });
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
