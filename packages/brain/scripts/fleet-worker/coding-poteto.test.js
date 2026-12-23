import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { registeredProductCases } from './coding-poteto-registered.cases.js';
import { codingReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';

const require = createRequire(import.meta.url);
const { launchPoteto, RECEIPT_FILES } = require('./coding-poteto.cjs');
const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const shellRunner = 'packages/brain/scripts/codex-bridge/runner.sh';
const authModule = 'packages/brain/scripts/coding-workflow/lib/codex-auth.mjs';
const workspaceLock = '.claude/skills/.skills-source.json';
const toonflowLock = '.claude/skills/skillsSource.json';
const sum = bytes => createHash('sha256').update(bytes).digest('hex');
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

async function fixture(run, { workspace = false, toonflow = false, registered = null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'poteto-production-launcher-')));
  const release = join(root,'release'), repo = join(root,'implementation'), worktrees = join(root,'worktrees');
  const account = join(root,'auth'), skills = join(root,'skills'), home = join(root,'home'), config = join(root,'authority');
  const toonflowSkills = join(root,'toonflow-skills');
  const job = { task_id:randomUUID(), run_id:randomUUID(), request_nonce:randomUUID(),
    account_id:workspace || toonflow || registered ? 'team6' : 'team1', branch:'cp-poteto-launcher',
    repo:registered ?? (toonflow ? 'perfectuser21/zenithjoy-toonflow' : workspace ? 'perfectuser21/zenithjoy-workspace' : 'perfectuser21/cecelia'), machine_id:'us-mac-m4' };
  const runDir = join(root,'state',job.task_id,job.run_id), requestFile = join(runDir,'request.json');
  const modelOutput = registered
    ? join(worktrees, 'registered-products', ...job.repo.split('/'), job.task_id, job.run_id, 'repository', 'model.json')
    : join(repo,'model.json');
  const done = () => existsSync(modelOutput);
  let currentRunId=job.run_id;
  let task = { task_type: 'codex_dev', executor_kind: 'external-worker', claimed_by: 'brain-tick-7' };
  let binding = { base_repo: job.repo, branch: job.branch };
  const brain = createServer((_req,res)=>{
    res.setHeader('content-type','application/json');
    const result = codingReceipt(job.task_id);
    result.coding_pathway_selection.actor = task.claimed_by;
    if (done() && (registered || toonflow)) {
      const actor = task.claimed_by, head = 'a'.repeat(40), pr_url = 'https://github.com/' + job.repo + '/pull/41';
      const proof = result.coding_pathway_verification;
      Object.assign(proof, { actor, head_sha: head, pr_url });
      result.ship_candidate = { task_id: job.task_id, stage: 'candidate', actor, head_sha: head, pr_url, repo: job.repo, pr_number: 41,
        evidence: proof.evidence.map(item => ({path:item.ref,sha256:item.sha256})) };
      const turn = verdict => ({ verdict, thread_id: randomUUID(), events_sha256: sum(verdict) });
      const observed = observation => ({ observation, sha256: sum(observation) });
      result.independent_e2e = {
        schema_version: 'poteto-independent-e2e/v1', task_id: job.task_id, repo: job.repo, pr: 41,
        base: binding.base_sha, head, development_run_id: currentRunId, development_actor: actor,
        qa_run_id: randomUUID(), qa_actor: 'codex:reviewer', verdict: 'PASS',
        playbook: proof.playbook, source_revision: proof.source_revision, codex: {base: turn('FAIL'), head: turn('PASS')},
        evidence: proof.evidence.map(({criterion}) => ({
          criterion, input_sha256: sum(criterion), base: observed('旧版失败'), head: observed('新版通过'),
        })),
      };
    }
    res.end(JSON.stringify({id:job.task_id, status:done()?'completed':'in_progress', ...task,
      payload:{current_run_id:currentRunId,...binding}, description:'保留原任务执行',
      result}));
  });
  try {
    for (const folder of [release,repo,worktrees,account,skills,home,config,runDir]) mkdirSync(folder,{mode:0o700,recursive:true});
    const files = {
      [shellRunner]:readFileSync(join(source,shellRunner)), [authModule]:readFileSync(join(source,authModule)),
      '.skills-source.json':'{}',
      'scripts/skills-source.py':'# launcher fixture\n',
      'scripts/ensure-skills-source.sh': `set -e\ntest "$SKILLS_SOURCE_DIR" = ${JSON.stringify(skills)}\nmkdir -p "$1/.claude/skills/dev"\necho "固定开发方法" > "$1/.claude/skills/dev/SKILL.md"\n`,
    };
    for (const file of RECEIPT_FILES) files['packages/brain/' + file] = readFileSync(join(source,'packages/brain',file));
    const git = (cwd,args) => execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
    const skillFiles = ['dev/SKILL.md', 'engine-ship/SKILL.md', 'engine-pr-watchdog/SKILL.md'];
    let toonflowPin;
    if (toonflow || registered) {
      const writeSkillSource = (checkout, profile, marker) => {
        mkdirSync(join(checkout, 'distribution'), { recursive: true });
        git(checkout, ['init', '-q', '-b', 'main']);
        const payloads = skillFiles.map(file => {
          const bytes = marker + ' ' + file;
          mkdirSync(dirname(join(checkout,file)), {recursive:true});
          writeFileSync(join(checkout,file), bytes);
          return { path:profile === 'coding' ? file : '.claude/skills/' + file, source:file, sha256:sum(bytes) };
        });
        const loader = `
import hashlib, json, pathlib, subprocess, sys
if sys.argv[1] in ('install', 'verify'):
    source = pathlib.Path(sys.argv[5])
    workspace = pathlib.Path(sys.argv[3])
    lock = json.loads((workspace / '.skills-source.json').read_text())
    git = ['git', '-C', str(source)]
    assert subprocess.check_output(git + ['rev-parse', 'HEAD'], text=True).strip() == lock['revision']
    catalog = subprocess.check_output(git + ['show', 'HEAD:distribution/catalog.json'])
    for entry in json.loads(catalog)['profiles'][lock['profile']]['files']:
        target = workspace / entry['path']
        data = (source / entry['source']).read_bytes()
        assert hashlib.sha256(data).hexdigest() == entry['sha256']
        if sys.argv[1] == 'install':
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        else:
            assert target.read_bytes() == data
else:
    source, workspace = map(pathlib.Path, sys.argv[1:])
    git = ['git', '-C', str(source)]
    lock = json.loads((workspace / '.claude/skills/skillsSource.json').read_text())
    loader = subprocess.check_output(git + ['show', 'HEAD:distribution/skills_source.py'])
    assert hashlib.sha256(loader).hexdigest() == lock['loader_sha256']
    assert source.joinpath('distribution/skills_source.py').read_bytes() == loader
`;
        writeFileSync(join(checkout,'distribution/skills_source.py'),loader);
        writeFileSync(join(checkout,'distribution/catalog.json'),JSON.stringify({version:1,profiles:{[profile]:{files:payloads}}}));
        git(checkout,['add','.']);
        git(checkout,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','-qm',marker]);
        return { version:1, repository:'perfectuser21/zenithjoy-skills', profile,
          revision:git(checkout,['rev-parse','HEAD']), loader_sha256:sum(loader) };
      };
      if (toonflow) toonflowPin = writeSkillSource(toonflowSkills,'coding','toonflow-locked');
      files['.skills-source.json'] = JSON.stringify(writeSkillSource(skills,'cecelia','central-old'));
      for (const file of ['scripts/ensure-skills-source.sh', 'scripts/skills-source.py']) {
        files[file] = readFileSync(join(source,file));
      }
    }
    for (const [file,bytes] of Object.entries(files)) {
      const target=join(release,file);
      mkdirSync(dirname(target),{recursive:true});writeFileSync(target,bytes);
    }
    git(release,['init','-q']);
    git(release,['add','.']);
    git(release,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','-qm','fixture']);
    const commit=git(release,['rev-parse','HEAD']);
    git(repo,['init','-q','-b', registered ? 'release/active' : toonflow ? 'master' : 'main']);
    let skillsRevision;
    if (registered) {
      mkdirSync(join(repo,'.claude/skills/dev'),{recursive:true});
      writeFileSync(join(repo,'.claude/skills/dev/SKILL.md'),'product-controlled dev');
      git(repo,['add','.']);
    }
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
    if (toonflow) {
      mkdirSync(dirname(join(repo,toonflowLock)),{recursive:true});
      writeFileSync(join(repo,toonflowLock),JSON.stringify(toonflowPin));
      git(repo,['add','--',toonflowLock]);
    }
    git(repo,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','--allow-empty','-qm','workspace fixture']);
    git(repo,['remote','add','origin',`https://github.com/${job.repo}.git`]);
    if (registered) binding = { ...binding, repo: job.repo.split('/')[1], base_ref: 'refs/heads/release/active',
      base_sha: git(repo, ['rev-parse','HEAD']), routing_receipt_id: randomUUID(), registered_coding:true, work_kind:'coding_mutation', orchestrator:'codex-bridge' };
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
const usedDev = args.at(-1).split('\\n').find(line => line.startsWith('先读取本发布版的统一开发 Skill：'))?.split('：').at(-1);
const runnerSkillRoot = usedDev && require('node:path').dirname(require('node:path').dirname(usedDev));
const chosen = runnerSkillRoot && ${JSON.stringify(skillFiles)}.map(file => {
  try { return require('node:fs').readFileSync(runnerSkillRoot+'/'+file,'utf8'); } catch { return null; }
});
const report = { chosen, cwd:process.cwd(), args, credentialsForwarded:!!process.env.OPENAI_API_KEY,
  githubAuthorized:process.env.GH_TOKEN==='fixture-github-credential', gitHelper:process.env.GIT_CONFIG_VALUE_1,
  shellGithubAuthorized:env.GH_TOKEN==='fixture-github-credential', unrelatedForwarded:!!process.env.UNRELATED_SECRET,
  workspaceManaged:process.env.POTETO_WORKSPACE_MANAGED, skillsSource, bootstrapStatus:bootstrap?.status };
require('node:fs').writeFileSync(${JSON.stringify(modelOutput)}, JSON.stringify(report));
if (process.env.GH_TOKEN) console.log(process.env.GH_TOKEN);
`, { mode: 0o500 });
    writeFileSync(join(account,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'synthetic-fixture-key'}),{mode:0o600});
    writeFileSync(requestFile,JSON.stringify(job),{mode:0o600});
    await new Promise(r=>brain.listen(0,'127.0.0.1',r));
    const profileFile=join(config,'profile.json');
    const credential = join(config, 'github.json');
    if (registered) writeFileSync(credential, JSON.stringify({repository:registered,token:'fixture-github-credential'}),{mode:0o600});
    writeFileSync(profileFile,JSON.stringify({release_repo:release,release_commit:commit,skills_repo:skills,
      home,codex:cli,model:'fixture-model',worktree_root:worktrees,brain_url:`http://127.0.0.1:${brain.address().port}`,
      ...(registered ? {registered_products:{[job.repo]:{base_branch:'release/active',github_credential_file:credential}}} : {}),
      ...(toonflow ? {toonflow_coding:true,toonflow_skills_repo:toonflowSkills} : {}),
      repositories:{[job.repo]:repo},accounts:{[job.account_id]:{mode:'api-only',home:account}}}),{mode:0o600});
    await run({requestFile,repo,options:{profileFile,profileUid:process.getuid()},modelOutput,worktrees,job,skills,skillsRevision,skillFiles,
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
      setWorkspaceShipping(options) {
        const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
        writeFileSync(profileFile, JSON.stringify({ ...profile, ...options }));
      },
      setWorkspaceSkills(value) {
        const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
        writeFileSync(profileFile, JSON.stringify({ ...profile, workspace_skills_repo: value }));
      },
      setToonflowSkills(value) {
        const profile = JSON.parse(readFileSync(profileFile));
        writeFileSync(profileFile, JSON.stringify({ ...profile, toonflow_skills_repo:value }));
      },
      createPinnedSkillsFamily({ alternate = 'valid', fixed = 'new' } = {}) {
        const family = join(root, 'pinned-product-skills');
        mkdirSync(family, { mode: 0o700 });
        const source = toonflow ? toonflowSkills : skills;
        const oldRevision = git(source, ['rev-parse', 'HEAD']);
        const old = join(family, 'skills-checkout-' + oldRevision);
        git(family, ['clone', '-q', '--no-local', source, old]);
        const checkout = join(family, 'staged');
        git(family, ['clone', '-q', '--no-local', old, checkout]);
        const selectedFile = 'engine-ship/SKILL.md';
        const skill = 'newly pinned product ship receipt';
        writeFileSync(join(checkout, selectedFile), skill);
        const catalogPath = join(checkout, 'distribution/catalog.json');
        const catalog = JSON.parse(readFileSync(catalogPath));
        const entry = catalog.profiles.coding.files.find(item => item.source === selectedFile);
        entry.sha256 = sum(alternate === 'corrupt-catalog' ? 'other bytes' : skill);
        writeFileSync(catalogPath, JSON.stringify(catalog));
        git(checkout, ['add', '.']);
        git(checkout, ['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid',
          'commit','-qm','pinned product successor']);
        const revision = git(checkout, ['rev-parse', 'HEAD']);
        const selected = join(family, 'skills-checkout-' + revision);
        if (alternate === 'symlink') symlinkSync(checkout, selected);
        else if (alternate !== 'missing') {
          const selectedSource = alternate === 'wrong-head' ? old : checkout;
          git(family, ['clone', '-q', '--no-local', selectedSource, selected]);
          if (alternate === 'writable') chmodSync(selected, 0o777);
          if (alternate === 'family-writable') chmodSync(family, 0o777);
        }
        const file = toonflow ? toonflowLock : workspaceLock;
        const lockPath = join(repo, file);
        const lock = JSON.parse(readFileSync(lockPath));
        const oldBase = git(repo, ['rev-parse', 'HEAD']);
        writeFileSync(lockPath, JSON.stringify({ ...lock, revision }));
        git(repo, ['add', '--', file]);
        git(repo, ['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid',
          'commit','-qm','pin successor Skills']);
        const newBase = git(repo, ['rev-parse', 'HEAD']);
        if (fixed === 'old' && !toonflow) git(repo, ['reset', '--hard', oldBase]);
        binding = { ...binding, base_sha: fixed === 'old' ? oldBase : newBase };
        return { old, oldRevision, selected, revision };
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
      getBinding() { return { ...binding }; }, setBinding(value) { binding = value; },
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
      expect(model.args.at(-1)).toContain('双版实测');
      expect(model.args.at(-1)).not.toContain('独立签名');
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
