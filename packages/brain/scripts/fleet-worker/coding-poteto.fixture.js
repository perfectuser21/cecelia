import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { codingReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';

const require = createRequire(import.meta.url);
const { RECEIPT_FILES } = require('./coding-poteto.cjs');
const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const shellRunner = 'packages/brain/scripts/codex-bridge/runner.sh';
const authModule = 'packages/brain/scripts/coding-workflow/lib/codex-auth.mjs';
const workspaceLock = '.claude/skills/.skills-source.json';
const toonflowLock = '.claude/skills/skillsSource.json';
const sum = bytes => createHash('sha256').update(bytes).digest('hex');
export const fixtureSkill = 'fixed ship receipt\n';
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

export async function fixture(run, { workspace = false, toonflow = false, registered = null, scoped = false, realRunner = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'poteto-production-launcher-')));
  const release = join(root,'release'), repo = join(root,'implementation'), worktrees = join(root,'worktrees');
  const account = join(root,'auth'), skills = join(root,'skills'), home = join(root,'home'), config = join(root,'authority');
  const toonflowSkills = join(root,'toonflow-skills');
  const job = { task_id:randomUUID(), run_id:randomUUID(), request_nonce:randomUUID(),
    account_id:workspace || toonflow || registered ? 'team6' : 'team1', branch:'cp-poteto-launcher',
    repo:registered ?? (toonflow ? 'perfectuser21/zenithjoy-toonflow' : workspace ? 'perfectuser21/zenithjoy-workspace' : 'perfectuser21/cecelia'), machine_id:'us-mac-m4' };
  const runDir = join(root,'state',job.task_id,job.run_id), requestFile = join(runDir,'request.json');
  const cecelia = job.repo === 'perfectuser21/cecelia';
  const modelOutput = join(runDir,'model.json');
  const done = () => existsSync(modelOutput);
  let currentRunId=job.run_id, workspaceResume=null, resumeReads=0;
  let scopeAuthority = true, scopedAuthority = null;
  let task = { task_type: 'codex_dev', executor_kind: 'external-worker', claimed_by: 'brain-tick-7' };
  let binding = { base_repo: job.repo, branch: job.branch };
  const brain = createServer((req,res)=>{
    if (req.url===`/api/brain/tasks/${job.task_id}/managed-workspace-resume?run_id=${job.run_id}`) {
      resumeReads++;
      if(currentRunId!==job.run_id){res.writeHead(409);res.end();return;}
      if(workspaceResume){res.setHeader('content-type','application/json');res.end(JSON.stringify(workspaceResume));return;}
      res.writeHead(204); res.end(); return;
    }
    if (req.url.includes('/managed-workspace-resume')) { res.writeHead(404); res.end(); return; }
    res.setHeader('content-type','application/json');
    const result = codingReceipt(job.task_id);
    result.coding_pathway_selection.actor = task.claimed_by;
    if (done() && (registered || toonflow)) {
      const actor = task.claimed_by, head = 'a'.repeat(40), pr_url = 'https://github.com/' + job.repo + '/pull/41';
      delete result.coding_pathway_verification;
      const identity = { schema_version: 1, task_id: job.task_id, actor, head_sha: head, pr_url, repo: job.repo, pr_number: 41 };
      result.ship_candidate = { ...identity, stage: 'candidate', current_run_id: currentRunId,
        pr_state: 'OPEN', merged: false, facts: ['两版实测通过'], dod_evidence: { 原用例通过: sum('通过') },
        evidence: [{ path: '/tmp/receipt.json', sha256: sum('通过'), command: 'node --test',
          result: 'PASS', verifier: 'codex:reviewer', head_sha: head }] };
      result.ship_terminal = { ...identity, pr_state: 'MERGED', merge_sha: 'd'.repeat(40), pending_criteria: [] };
    }
    res.end(JSON.stringify({id:job.task_id, status:done()?'completed':'in_progress', ...task,
      ...(scopeAuthority ? {director_scope_authority:{run_id:currentRunId,scope:scopedAuthority}} : {}),
      payload:{current_run_id:currentRunId,...binding}, description:'保留原任务执行',
      result}));
  });
  try {
    for (const folder of [release,repo,worktrees,account,skills,home,config,runDir]) mkdirSync(folder,{mode:0o700,recursive:true});
    const files = {
      [shellRunner]:realRunner ? readFileSync(join(source,shellRunner), 'utf8') : readFileSync(join(source,shellRunner), 'utf8').replace(
        'if ! require_managed_model_hook; then', 'if false; then'), [authModule]:readFileSync(join(source,authModule)),
      '.skills-source.json':'{}',
      'scripts/skills-source.py':'# launcher fixture\n',
      'scripts/ensure-skills-source.sh': `set -e\ntest "$SKILLS_SOURCE_DIR" = ${JSON.stringify(skills)}\nmkdir -p "$1/.claude/skills/dev"\necho "固定开发方法" > "$1/.claude/skills/dev/SKILL.md"\n`,
    };
    for (const file of RECEIPT_FILES) files['packages/brain/' + file] = readFileSync(join(source,'packages/brain',file));
    const git = (cwd,args) => execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
    if (cecelia) {
      const upstream = join(home, '.local/share/pstack-upstream-20261108');
      mkdirSync(upstream,{recursive:true}); git(upstream,['init','-q','-b','main']);
      for (const file of ['pstack/skills/poteto-mode/SKILL.md','pstack/skills/poteto-mode/worker.md','pstack/skills/poteto-mode/playbooks/bug-fix.md','cursor-team-kit/skills/deslop/SKILL.md']) {
        mkdirSync(dirname(join(upstream,file)),{recursive:true}); writeFileSync(join(upstream,file),'fixture original');
      }
      git(upstream,['add','.']); git(upstream,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','pstack fixture']);
      const revision = git(upstream,['rev-parse','HEAD']);
      const pstackLock = JSON.stringify({repository:'cursor/plugins',revision});
      files['scripts/ensure-skills-source.sh'] += `printf '%s' '${pstackLock}' > "$1/.claude/skills/dev/pstack.lock.json"\n`;
      const payloads = {'.claude/skills/dev/SKILL.md':'固定开发方法\n', '.claude/skills/dev/pstack.lock.json':pstackLock};
      git(skills,['init','-q','-b','main']); mkdirSync(join(skills,'distribution'));
      const entries = Object.entries(payloads).map(([path, content]) => ({path,sha256:sum(content),mode:'100644'}));
      writeFileSync(join(skills,'distribution/catalog.json'),JSON.stringify({profiles:{cecelia:{files:entries}}}));
      git(skills,['add','.']); git(skills,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','skills fixture']);
      const skillsRevision = git(skills,['rev-parse','HEAD']);
      files['.skills-source.json'] = JSON.stringify({revision:skillsRevision,profile:'cecelia'});
      const state = JSON.stringify({revision:skillsRevision,files:Object.fromEntries(entries.map(({path,sha256}) => [path,sha256]))});
      files['scripts/ensure-skills-source.sh'] += `printf '%s' '${state}' > "$1/.skills-source-state.json"\n`;
    }
    if (scoped) {
      task = {...task,area_id:'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358',project_id:'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1'};
      const requestId = randomUUID();
      scopedAuthority = {resolver:'director-cecelia-f1-v1',status:'frozen',domain:'ci_tests',domain_version:1,request_id:requestId,
        exact_paths:['scripts/ci/__tests__/basic-workflow.test.mjs','scripts/ci/__tests__/basic-concurrency.test.mjs'],path_prefixes:['scripts/ci/__tests__/director-ci/']};
      binding = {...binding,director_request_id:requestId,director_coding_scope:scopedAuthority,depends_on:[]};
    }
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
    if (scoped) {
      for (const file of scopedAuthority.exact_paths) { mkdirSync(dirname(join(repo,file)),{recursive:true}); writeFileSync(join(repo,file),'fixture'); }
      writeFileSync(join(repo,'.gitignore'),'node_modules/\n'); git(repo,['add','.']);
    }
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
    const options = { profileUid: process.getuid() };
    if (cecelia) {
      const upstream = join(root, 'upstream');
      function commitRules(directory, rules) {
        writeFileSync(join(directory, 'AGENTS.md'), rules);
        git(directory, ['add', 'AGENTS.md']);
        git(directory, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', rules]);
        return git(directory, ['rev-parse', 'HEAD']);
      }
      commitRules(repo, 'old check-dod-mapping');
      git(root, ['clone', '-q', '--no-local', repo, upstream]);
      binding = { ...binding, repo: 'cecelia', map_scope: ['F1'],
        base_sha: commitRules(upstream, 'frozen rules'), work_kind: 'coding_mutation',
        orchestrator: 'codex-bridge', routing_receipt_id: randomUUID() };
      commitRules(upstream, 'newer rules');
      options.ceceliaTransport = url => {
        if (url !== 'https://github.com/perfectuser21/cecelia.git') throw Error('wrong remote');
        return upstream;
      };
    }
    const cli=join(config,'codex-fixture');
    writeFileSync(cli, `#!${process.execPath}
const args = process.argv.slice(2);
if (${realRunner} && args[0] === 'app-server') process.exit(1);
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
if (${cecelia}) {
  report.head = require('node:child_process').execFileSync('/usr/bin/git', ['rev-parse','HEAD'], {encoding:'utf8'}).trim();
  report.rules = require('node:fs').readFileSync('AGENTS.md','utf8');
  report.worktreeRoot = process.env.WORKTREE_BASE;
  report.projectRoot = process.env.CODEX_PROJECT_ROOT;
  require('node:fs').writeFileSync('model-write', process.cwd());
}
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
    await run({requestFile,repo,release,options:{profileFile,...options},modelOutput,worktrees,job,skills,skillsRevision,skillFiles,
      setWorkspaceResume(value) { workspaceResume=value; }, getResumeReads() { return resumeReads; },
      setScopeAuthority(value) { scopeAuthority = value; },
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
