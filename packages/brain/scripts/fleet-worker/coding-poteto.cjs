#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');

const { TOONFLOW, managedRuntimeFailure, matchesToonflowCodingPayload, resolveRegisteredWorkerBaseBranch } = require('./managed-coding-repositories.cjs');
const { validCodingStart } = require('./coding-http.cjs');
const { requireProtectedParents } = require('./coding-runner.cjs');
const PROFILE = '/usr/local/etc/cecelia/poteto-runner.json';
const CECELIA = 'perfectuser21/cecelia';
const WORKSPACE = 'perfectuser21/zenithjoy-workspace';
const RUNNER = 'packages/brain/scripts/codex-bridge/runner.sh';
const AUTH = 'packages/brain/scripts/coding-workflow/lib/codex-auth.mjs';
const RELEASE_LOCK = '.skills-source.json';
const SKILL_BOOTSTRAP = 'scripts/ensure-skills-source.sh';
const RECEIPT_FILES = Object.freeze([
  'scripts/codex-bridge/coding-skill.sh', 'scripts/codex-bridge/managed-usage.sh',
  'src/f1-authority-evidence/evidence.js', 'scripts/fleet-worker/poteto-qa-probe.mjs', 'scripts/fleet-worker/poteto-qa-cases.mjs',
  'package.json', 'scripts/fleet-worker/managed-coding-repositories.cjs',
  ...['coding-pathway-completion.js', 'shipping-evidence.js', 'task-type-registry.js', 'task-status-transitions.js', 'toonflow-preparation.js',
    'toonflow-link-review.js', 'poteto-independent-e2e.js', 'coding-investigation-contract.js',
    'poteto-playbooks.js', 'pstack-releases.json'].map(file => 'src/lib/' + file),
]);
const SOURCES = [RUNNER, AUTH, RELEASE_LOCK, SKILL_BOOTSTRAP, 'scripts/skills-source.py',
  ...RECEIPT_FILES.map(file => 'packages/brain/' + file)];
const WORKSPACE_CODING_LOCK = '.claude/skills/.skills-source.json';
const TOONFLOW_CODING_LOCK = '.claude/skills/skillsSource.json';
const SKILLS_CATALOG = 'distribution/catalog.json';
const SKILLS_LOADER = 'distribution/skills_source.py';
const REVISION = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
// The coding profile is relative to the skills directory. The fixed runner calls
// its bootstrap with the adapter root and then reads .claude/skills/dev/SKILL.md.
const TOONFLOW_SKILL_BOOTSTRAP = `#!/usr/bin/env bash
set -euo pipefail
root="$1"
python_bin=python3
command -v python3 >/dev/null 2>&1 || python_bin=python
for action in install verify; do
  "$python_bin" "$root/scripts/skills-source.py" "$action" --workspace "$root/.claude/skills" --source "$SKILLS_SOURCE_DIR"
done
`;

function protectedJson(file, uid, forbiddenMode = 0o022) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & forbiddenMode)
      || stat.size > 16384) throw Error('poteto_configuration_unprotected');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function directory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('poteto_directory_invalid');
  const resolved = fs.realpathSync(value);
  if (!fs.statSync(resolved).isDirectory() || resolved === path.parse(resolved).root) throw Error('poteto_directory_invalid');
  return resolved;
}

function lockedGit(repo, args, { input, protectedCheckout = false } = {}) {
  return execFileSync('/usr/bin/git', [
    '--no-replace-objects', ...(protectedCheckout ? ['-c', `safe.directory=${repo}`] : []), '-C', repo, ...args,
  ], {
    timeout: 10000, maxBuffer: 1048576, input, stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', HOME: '/var/empty', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
}

const gitSource = (repo, commit, file) => lockedGit(repo, ['show', `${commit}:${file}`]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const safeSkillPath = value => typeof value === 'string' && !/[\\\u0000-\u001f]/.test(value)
  && value.split('/').every(part => part && !['.', '..', '.git'].includes(part));

function readProductCodingLock(repo, revision, product) {
  const lockPath = product === 'toonflow' ? TOONFLOW_CODING_LOCK : WORKSPACE_CODING_LOCK;
  try {
    const bytes = gitSource(repo, revision, lockPath);
    const lock = JSON.parse(bytes);
    if (lock?.version === 1 && lock.repository === 'perfectuser21/zenithjoy-skills' && lock.profile === 'coding'
      && typeof lock.revision === 'string' && REVISION.test(lock.revision)
      && typeof lock.loader_sha256 === 'string' && DIGEST.test(lock.loader_sha256)) return { lock, bytes };
  } catch {}
  throw Error(`poteto_${product}_skills_lock_invalid`);
}

function productSkillsCheckout(lock, configured, checkout, ownerUid, product) {
  const pinned = /^skills-checkout-([a-f0-9]{40})$/.exec(path.basename(checkout));
  if (configured !== checkout || !pinned || pinned[1] === lock.revision) return checkout;

  // Only the canonical checkout family under the protected profile's own path
  // can supply another release. The product lock contributes a commit, never a path.
  try {
    const parent = path.dirname(checkout);
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.uid !== ownerUid || stat.mode & 0o022) throw Error('family');
    if (ownerUid === 0) requireProtectedParents(checkout);
    const selected = path.join(parent, 'skills-checkout-' + lock.revision);
    if (fs.realpathSync(selected) !== selected) throw Error('checkout');
    return selected;
  } catch {
    throw Error(`poteto_${product}_skills_source_unverified`);
  }
}

function stageProductCodingSkills(lock, skills, adapter, ownerUid, product) {
  const metadata = path.join(skills, '.git');
  try {
    const headFile = path.join(metadata, 'HEAD');
    const workerUid = process.getuid();
    const protectedOwner = info => [ownerUid, workerUid].includes(info.uid) && !(info.mode & 0o022);
    for (const dir of [skills, metadata]) {
      const info = fs.lstatSync(dir);
      if (!info.isDirectory() || !protectedOwner(info)) throw Error('directory');
    }
    const info = fs.lstatSync(headFile);
    if (!info.isFile() || !protectedOwner(info)) throw Error('head');
    if (ownerUid === 0) requireProtectedParents(headFile, workerUid);
    const read = (...args) => lockedGit(skills, args, { protectedCheckout: true });
    const resolve = object => read('rev-parse', '--verify', object).toString().trim();
    if (read('rev-parse', '--show-toplevel').toString().trim() !== skills
      || resolve('HEAD^{commit}') !== lock.revision) throw Error('revision');

    const blob = file => read('show', `${lock.revision}:${file}`);
    const catalog = blob(SKILLS_CATALOG);
    const loader = blob(SKILLS_LOADER);
    const metadataValue = JSON.parse(catalog);
    const entries = metadataValue?.profiles?.coding?.files;
    if (metadataValue?.version !== 1 || digest(loader) !== lock.loader_sha256
      || !Array.isArray(entries) || entries.length === 0) throw Error('catalog');
    const files = new Map([[SKILLS_CATALOG, catalog], [SKILLS_LOADER, loader]]);
    for (const entry of entries) {
      if (!safeSkillPath(entry?.source) || !DIGEST.test(entry.sha256)) throw Error('entry');
      const payload = blob(entry.source);
      if (digest(payload) !== entry.sha256) throw Error('checksum');
      files.set(entry.source, payload);
    }

    const target = path.join(adapter, `${product}-coding-skills`);
    fs.mkdirSync(target, { mode: 0o700 });
    lockedGit(target, ['init', '--quiet', '--template=']);
    // Toonflow also compares the loader worktree bytes to its Git blob.
    // Carry only the required Git objects, without remotes or alternates.
    for (const [type, oid] of [
      ['commit', lock.revision], ['tree', resolve(`${lock.revision}^{tree}`)],
      ['tree', resolve(`${lock.revision}:distribution`)], ['blob', resolve(`${lock.revision}:${SKILLS_CATALOG}`)],
      ...(product === 'toonflow' ? [['blob', resolve(`${lock.revision}:${SKILLS_LOADER}`)]] : []),
    ]) {
      const raw = read('cat-file', type, oid);
      if (lockedGit(target, ['hash-object', '-w', '-t', type, '--stdin'], { input: raw }).toString().trim() !== oid) {
        throw Error('object');
      }
    }
    lockedGit(target, ['update-ref', '--no-deref', 'HEAD', lock.revision]);
    for (const [file, payload] of files) {
      const output = path.join(target, file);
      fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
      fs.writeFileSync(output, payload, { flag: 'wx', mode: 0o400 });
    }
    return target;
  } catch {
    throw Error(`poteto_${product}_skills_source_unverified`);
  }
}

const toml = value => typeof value === 'object' && value !== null && !Array.isArray(value)
  ? `{${Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}=${toml(entry)}`).join(',')}}`
  : JSON.stringify(value);

function workspaceProject(worktrees, source, remote, taskId, base = {}) {
  const root = path.join(worktrees, base.branch === TOONFLOW.branch ? 'toonflow-managed' : 'workspace-managed', taskId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (directory(root) !== root) throw Error('poteto_workspace_directory_mismatch');
  const repository = path.join(root, 'repository');
  const git = args => execFileSync('/usr/bin/git', args, {
    env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/var/empty', GIT_CONFIG_NOSYSTEM: '1',
      ...(base.token && { GH_TOKEN: base.token, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
        GIT_CONFIG_VALUE_0: '!gh auth git-credential' }) },
    timeout: 120_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const toonflow = base.branch === TOONFLOW.branch;
  const canonicalSource = `https://github.com/${TOONFLOW.repo}.git`;
  if (toonflow && git(['ls-remote', '--exit-code', '--', canonicalSource, TOONFLOW.baseRef]).split(/\s+/)[0] !== base.sha) {
    throw Error('poteto_toonflow_master_stale');
  }
  if (!fs.existsSync(repository)) {
    const staging = fs.mkdtempSync(path.join(root, 'prepare-'));
    try {
      git(['clone', '--template=', '--no-hardlinks', '--no-tags', '--single-branch', '--branch', base.branch ?? 'main', '--', toonflow ? canonicalSource : source, staging]);
      git(['-C', staging, 'remote', 'set-url', 'origin', remote]);
      if (!toonflow && base.sha && git(['-C', staging, 'rev-parse', 'HEAD']) !== base.sha) {
        const fixedRemote = `https://github.com/${WORKSPACE}.git`;
        git(['-C', staging, 'fetch', '--no-tags', '--', fixedRemote, 'refs/heads/main']);
        if (git(['-C', staging, 'rev-parse', 'FETCH_HEAD']) !== base.sha) throw Error('poteto_workspace_base_stale');
        git(['-C', staging, 'update-ref', 'refs/remotes/origin/main', base.sha]);
        git(['-C', staging, 'reset', '--hard', base.sha]);
      }
      fs.renameSync(staging, repository);
    } finally {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  if (directory(repository) !== repository || !fs.lstatSync(path.join(repository, '.git')).isDirectory()
    || git(['-C', repository, 'config', '--local', '--get', 'remote.origin.url']) !== remote) {
    throw Error('poteto_workspace_directory_mismatch');
  }
  if (toonflow) {
    const ref = `refs/remotes/origin/${base.branch}`;
    if (git(['-C', repository, 'rev-parse', '--verify', `${ref}^{commit}`]) !== base.sha) {
      throw Error('poteto_toonflow_master_stale');
    }
  }
  return { root, repository };
}

function registeredCredential(cfg, repo, uid) {
  const profile = cfg.registered_products[repo];
  try {
    if (profile.github_credential === 'worker' && !Object.hasOwn(profile, 'github_credential_file')
      && process.env.GH_TOKEN) return { token: process.env.GH_TOKEN };
    const file = profile.github_credential_file;
    if (Object.hasOwn(profile, 'github_credential') || !path.isAbsolute(file)
      || fs.realpathSync(file) !== file) throw Error('file');
    if (uid === 0) requireProtectedParents(file);
    const credential = protectedJson(file, uid, 0o037);
    if (credential?.repository === repo && typeof credential.token === 'string'
      && /^\S+$/.test(credential.token)) return { token: credential.token, file };
  } catch {}
  throw Error('poteto_registered_credential_invalid');
}

function isolatedProject(worktrees, job, base, branch, token, transport) {
  const cecelia = job.repo === CECELIA;
  const canonical = `https://github.com/${job.repo}.git`;
  const source = transport(canonical);
  const env = {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/var/empty',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GH_TOKEN: token, GH_PROMPT_DISABLED: '1', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '!gh auth git-credential',
  };
  const git = (...args) => execFileSync('/usr/bin/git', args, {
    cwd: '/', env, timeout: 120_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (!cecelia) {
    const ref = `refs/heads/${branch}`;
    const advertised = git('ls-remote', '--symref', '--', source, 'HEAD', ref).split('\n');
    const expected = [`ref: ${ref}\tHEAD`, `${base}\tHEAD`, `${base}\t${ref}`];
    if (!expected.every(line => advertised.includes(line))) throw Error('poteto_registered_base_stale');
  }
  let taskRoot = worktrees;
  for (const segment of ['registered-products', ...job.repo.split('/'), job.task_id]) {
    taskRoot = path.join(taskRoot, segment);
    try { fs.mkdirSync(taskRoot, { mode:0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!fs.lstatSync(taskRoot).isDirectory()) throw Error('poteto_workspace_directory_mismatch');
  }
  const root = path.join(taskRoot, job.run_id);
  fs.mkdirSync(root, { mode:0o700 });
  const repository = path.join(root, 'repository');
  try {
    const checkout = cecelia ? path.join(root, 'source') : repository;
    git('clone', '--template=', '--no-local', '--no-tags', '--single-branch', '--branch', branch,
      ...(cecelia ? ['--no-checkout'] : []), '--', source, checkout);
    git('-C', checkout, 'remote', 'set-url', 'origin', canonical);
    if (cecelia) {
      try { git('-C', checkout, 'merge-base', '--is-ancestor', base, 'refs/remotes/origin/main'); }
      catch { throw Error('poteto_cecelia_base_invalid'); }
      git('-C', checkout, 'worktree', 'add', '-b', job.branch, repository, base);
      if (git('-C', repository, 'rev-parse', 'HEAD') !== base) throw Error('poteto_cecelia_base_stale');
    } else {
      if (git('-C', repository, 'rev-parse', '--verify', 'HEAD^{commit}') !== base) throw Error('poteto_registered_base_stale');
      git('-C', repository, 'switch', '-c', job.branch, base);
    }
    return { root, repository };
  } catch (error) {
    fs.rmSync(root, { recursive:true, force:true });
    throw error;
  }
}

function isolatedTaskMatches(job, payload, branch) {
  const cecelia = job.repo === CECELIA;
  return (cecelia ? payload.registered_coding === undefined : payload.registered_coding === true)
    && (payload.base_repo === job.repo || (cecelia && payload.base_repo === `https://github.com/${CECELIA}`))
    && [job.repo, job.repo.split('/')[1]].includes(payload.repo)
    && ((cecelia && payload.base_ref === undefined) || payload.base_ref === `refs/heads/${branch}`)
    && typeof payload.base_sha === 'string' && REVISION.test(payload.base_sha)
    && payload.work_kind === 'coding_mutation' && payload.orchestrator === 'codex-bridge'
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(payload.routing_receipt_id ?? '');
}

async function launchPoteto(requestFile, {
  profileFile = PROFILE, profileUid = 0, prepareProduct = workspaceProject, registeredTransport = url => url, ceceliaTransport = url => url,
} = {}) {
  if (path.basename(requestFile ?? '') !== 'request.json' || !path.isAbsolute(requestFile)) throw Error('poteto_request_invalid');
  const job = protectedJson(requestFile, process.getuid(), 0o077);
  if (profileUid === 0) requireProtectedParents(profileFile);
  const cfg = protectedJson(profileFile, profileUid);
  const lookup = repo => resolveRegisteredWorkerBaseBranch(cfg, repo);
  if (!validCodingStart(job, lookup)) throw Error('poteto_request_invalid');
  const registeredBranch = lookup(job.repo);
  const root = directory(path.dirname(requestFile));
  if (path.basename(root) !== job.run_id || path.basename(path.dirname(root)) !== job.task_id) throw Error('poteto_request_binding_invalid');
  const workspace = job.repo === WORKSPACE;
  const workspaceShipping = workspace && (Object.hasOwn(cfg, 'workspace_shipping_task_id')
    ? cfg.workspace_shipping_task_id === job.task_id : cfg.workspace_shipping_proof === true);
  const toonflow = job.repo === TOONFLOW.repo;
  const cecelia = job.repo === CECELIA;
  const branch = cecelia ? 'main' : registeredBranch;
  if (registeredBranch && job.account_id !== 'team6') throw Error('poteto_registered_coding_disabled');
  if (toonflow && (cfg.toonflow_coding !== true || job.account_id !== 'team6')) {
    throw Error('poteto_toonflow_coding_disabled');
  }
  if (workspace && (cfg.workspace_coding !== true || job.account_id !== 'team6')) {
    throw Error('poteto_workspace_coding_disabled');
  }
  let repo = directory(cfg.repositories?.[job.repo]);
  const account = cfg.accounts?.[job.account_id];
  const accountHome = directory(account?.home);
  const release = directory(cfg.release_repo);
  const skills = directory(cfg.skills_repo);
  // The outer runner verifies its central release lock independently of the product lock.
  const workspaceSkillsCheckout = workspace && Object.hasOwn(cfg, 'workspace_skills_repo')
    ? directory(cfg.workspace_skills_repo) : skills;
  let toonflowSkillsCheckout;
  if (toonflow) {
    try { toonflowSkillsCheckout = directory(cfg.toonflow_skills_repo); }
    catch { throw Error('poteto_toonflow_skills_source_unverified'); }
  }
  const home = directory(cfg.home);
  let worktrees = directory(cfg.worktree_root);
  if (!REVISION.test(cfg.release_commit ?? '')
    || !/^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]{1,5}$/.test(cfg.brain_url ?? '')
    || !path.isAbsolute(cfg.codex ?? '') || !fs.statSync(cfg.codex).isFile()) throw Error('poteto_configuration_invalid');
  fs.accessSync(cfg.codex, fs.constants.X_OK);

  // The model can change the implementation workspace, not the host's authorities.
  const stateRoot = path.dirname(path.dirname(root));
  const privateRoots = [path.dirname(profileFile), stateRoot, path.join(home, '.credentials'), '/var/run', '/private/var/run',
    ...Object.values(cfg.accounts).map(entry => directory(entry.home)), release, skills];
  if (workspaceSkillsCheckout !== skills) privateRoots.push(workspaceSkillsCheckout);
  if (toonflowSkillsCheckout) privateRoots.push(toonflowSkillsCheckout);
  const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
  const writableRoots = [repo, worktrees];
  if (branch && overlaps(repo, worktrees)) throw Error('poteto_workspace_overlaps_authority');
  if (writableRoots.some(workspace => privateRoots.some(authority => overlaps(workspace, authority)))) {
    throw Error('poteto_workspace_overlaps_authority');
  }
  const remote = execFileSync('/usr/bin/git', ['-C', repo, 'config', '--get', 'remote.origin.url'], {
    timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (![`https://github.com/${job.repo}`,`https://github.com/${job.repo}.git`,`git@github.com:${job.repo}.git`].includes(remote)) {
    throw Error('poteto_repository_binding_invalid');
  }
  let githubToken = process.env.GH_TOKEN;
  const response = await fetch(`${cfg.brain_url}/api/brain/tasks/${job.task_id}`, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const task = response.ok ? await response.json() : null;
  if (task?.id !== job.task_id || task.payload?.current_run_id !== job.run_id) throw Error('poteto_brain_binding_mismatch');
  const model = Object.hasOwn(task.payload, 'model') ? task.payload.model : 'gpt-6.1-terra';
  const effortByType = cfg.task_reasoning_effort ?? {};
  if (!effortByType || typeof effortByType !== 'object' || Array.isArray(effortByType)
    || Object.entries(effortByType).some(([key, value]) => !/^[a-z][a-z0-9_]{0,63}$/.test(key)
      || !['medium', 'high', 'xhigh'].includes(value))) throw Error('poteto_reasoning_configuration_invalid');
  const effort = Object.hasOwn(task.payload, 'reasoning_effort') ? task.payload.reasoning_effort
    : effortByType[task.task_type] ?? 'medium';
  if (model !== 'gpt-6.1-terra' || !['medium', 'high', 'xhigh'].includes(effort)) {
    throw Error('poteto_model_selection_invalid');
  }
  const failure = managedRuntimeFailure(task.payload, cfg);
  if (failure) throw Object.assign(Error(failure.reason), { exitCode: failure.code });
  const boundRepo = task.payload.base_repo ?? task.payload.repo;
  if (workspaceShipping && !REVISION.test(task.payload.base_sha ?? '')) throw Error('poteto_workspace_base_stale');
  if (task.task_type !== 'codex_dev' || task.status !== 'in_progress' || task.executor_kind !== 'external-worker'
    || typeof task.claimed_by !== 'string' || !task.claimed_by.trim() || task.payload.branch !== job.branch
    || (toonflow && !matchesToonflowCodingPayload(task.payload))
    || (workspace && ![WORKSPACE, 'zenithjoy-workspace', `https://github.com/${WORKSPACE}`].includes(boundRepo))
    || (branch && !isolatedTaskMatches(job, task.payload, branch))) {
    throw Error('poteto_brain_binding_mismatch');
  }
  let isolated;
  if (registeredBranch) {
    const credential = registeredCredential(cfg, job.repo, profileUid);
    githubToken = credential.token;
    if (credential.file) privateRoots.push(credential.file);
  }
  if (branch) {
    isolated = isolatedProject(worktrees, job, task.payload.base_sha, branch, githubToken, cecelia ? ceceliaTransport : registeredTransport);
  } else {
    const fixedBase = toonflow ? { branch: TOONFLOW.branch, sha: task.payload.base_sha }
      : workspaceShipping ? { branch: 'main', sha: task.payload.base_sha, token: githubToken } : undefined;
    isolated = prepareProduct(worktrees, repo, remote, job.task_id, fixedBase);
    if (workspaceShipping && execFileSync('/usr/bin/git', ['-C', isolated.repository, 'rev-parse', 'refs/heads/main'],
      { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== fixedBase.sha) {
      throw Error('poteto_workspace_base_stale');
    }
  }
  privateRoots.push(repo);
  repo = isolated.repository;
  worktrees = isolated.root;
  const adapter = path.join(root, '.poteto-adapter');
  fs.mkdirSync(adapter, { mode: 0o700 });
  const product = toonflow ? 'toonflow' : 'workspace';
  const productLock = workspace || toonflow ? readProductCodingLock(repo, toonflow || workspaceShipping ? task.payload.base_sha : 'HEAD', product) : null;
  let productSkills = null;
  if (productLock) {
    const configured = toonflow ? cfg.toonflow_skills_repo : cfg.workspace_skills_repo;
    const checkout = toonflow ? toonflowSkillsCheckout : workspaceSkillsCheckout;
    const selected = productSkillsCheckout(productLock.lock, configured, checkout, profileUid, product);
    if ([...writableRoots, repo, worktrees].some(workspace => overlaps(workspace, selected))) {
      throw Error('poteto_workspace_overlaps_authority');
    }
    if (!privateRoots.includes(selected)) privateRoots.push(selected);
    productSkills = stageProductCodingSkills(productLock.lock, selected, adapter, profileUid, product);
  }
  if (toonflow) {
    const skillRoot = path.join(adapter, '.claude/skills');
    fs.mkdirSync(skillRoot, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(skillRoot, RELEASE_LOCK), productLock.bytes, { flag: 'wx', mode: 0o600 });
  }
  for (const file of SOURCES) {
    const target = path.join(adapter, file);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    let bytes;
    if (toonflow && file === RELEASE_LOCK) bytes = productLock.bytes;
    else if (toonflow && file === SKILL_BOOTSTRAP) bytes = TOONFLOW_SKILL_BOOTSTRAP;
    else bytes = gitSource(release, cfg.release_commit, file);
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
  }
  const { prepareCodexAuth } = await import(pathToFileURL(path.join(adapter, AUTH)));
  const prepared = prepareCodexAuth({ mode: account.mode, home: accountHome }, { codex: { args: [], env_keys: [] } });
  const argsFile = path.join(root, 'model-permissions.json');
  const filesystem = {
    [repo]: 'write',
    [worktrees]: 'write',
    [adapter]: 'read',
    ...Object.fromEntries(privateRoots.map(item => [item, 'deny'])),
  };
  const policy = { commander_activity: { extends: ':workspace', filesystem, network: { enabled: true } } };
  const args = prepared.args.map(arg => arg.startsWith('permissions=') ? `permissions=${toml(policy)}` : arg);
  const githubEnvironment = githubToken ? {
    GH_TOKEN: githubToken, GH_PROMPT_DISABLED: '1',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: '!gh auth git-credential',
  } : {};
  if (githubEnvironment.GH_TOKEN || productSkills) {
    const shellPolicy = {
      ignore_default_excludes: true,
      include_only: [
        'PATH', 'HOME', 'LANG', 'LC_*', 'TERM', 'TMPDIR',
        'BRAIN_URL', 'BRAIN_API_URL', 'CODEX_HOME', 'CODEX_PROJECT_ROOT',
        'WORKTREE_BASE', 'CECELIA_HEADLESS',
        ...(workspace ? ['POTETO_WORKSPACE_MANAGED'] : []),
        ...(productSkills ? ['CODING_SKILLS_SOURCE_DIR'] : []),
        ...Object.keys(githubEnvironment),
      ],
    };
    args.push('-c', `shell_environment_policy=${toml(shellPolicy)}`);
  }
  fs.writeFileSync(argsFile, JSON.stringify(args), { flag: 'wx', mode: 0o600 });

  const log = fs.openSync(path.join(root, 'runner.log'), 'wx', 0o600);
  try {
    const child = spawn('/bin/bash', [path.join(adapter, RUNNER), '--task-id', job.task_id, '--branch', job.branch], {
      cwd: repo, stdio: ['ignore', log, log],
      env: {
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8',
        CODEX_BIN: cfg.codex, CODEX_HOME: accountHome, CODEX_MODEL: model, CODEX_REASONING_EFFORT: effort,
        CODEX_MANAGED_ARGS_FILE: argsFile, CODEX_MAX_RETRIES: '3',
        POTETO_EXPECTED_RUN: job.run_id, POTETO_EXPECTED_OWNER: task.claimed_by ?? "",
        WORKTREE_BASE: worktrees,
        CODEX_PROJECT_ROOT: repo, BRAIN_API_URL: cfg.brain_url, BRAIN_URL: cfg.brain_url,
        SKILLS_SOURCE_DIR: toonflow ? productSkills : skills,
        ...(registeredBranch ? { POTETO_REGISTERED_BASE_REF: task.payload.base_ref, POTETO_REGISTERED_BASE_SHA: task.payload.base_sha } : {}),
        ...(toonflow ? { POTETO_TOONFLOW_MANAGED_BASE: task.payload.base_sha } : {}),
        ...(toonflow && cfg.toonflow_shipping_proof === true ? { POTETO_TOONFLOW_SHIPPING_RUN_ROOT: root } : {}),
        ...(workspaceShipping && REVISION.test(task.payload.base_sha ?? '')
          ? { POTETO_WORKSPACE_SHIPPING_RUN_ROOT: root, POTETO_WORKSPACE_SHIPPING_BASE: task.payload.base_sha } : {}),
        ...(productSkills ? { CODING_SKILLS_SOURCE_DIR: productSkills } : {}),
        ...(workspace ? { POTETO_WORKSPACE_MANAGED: '1' } : {}),
        ...githubEnvironment,
      },
    });
    const [exitCode] = await once(child, 'exit');
    return Number.isInteger(exitCode) ? exitCode : 1;
  } finally {
    fs.closeSync(log);
  }
}

if (require.main === module) {
  launchPoteto(process.argv[2]).then(code => { process.exitCode = code; }, error => {
    process.exitCode = error.exitCode ?? 1;
  });
}

module.exports = { launchPoteto, RECEIPT_FILES };
