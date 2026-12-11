'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { supportsProtectedShipping, WORKSPACE_REPO } = require('./managed-coding-repositories.cjs');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const LIVE = new Set(['reserved', 'submitted', 'running']);
const WORKSPACE_SHIPPING_WINDOW_MS = 10 * 60_000;
const failure = (code, statusCode = 409) => Object.assign(new Error(code), { statusCode });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

function requireProtectedParents(file, ownerUid = 0) {
  let directory = path.dirname(fs.realpathSync(file));
  for (;;) {
    const stat = fs.statSync(directory);
    if (!stat.isDirectory() || ![0, ownerUid].includes(stat.uid) || (stat.mode & 0o022)) {
      throw failure('coding_launcher_unverified');
    }
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

function loadCodingLauncher(profile, options = {}) {
  if (!fs.existsSync(profile)) return null;
  try {
    const ownerUid = options.ownerUid ?? 0;
    const stat = fs.lstatSync(profile);
    if (!stat.isFile() || stat.uid !== ownerUid || (stat.mode & 0o022) || stat.size > 4096) {
      throw failure('coding_launcher_config_invalid', 503);
    }
    requireProtectedParents(profile, ownerUid);
    const cfg = readJson(profile);
    const expectedFields = options.requireRelease ? 'artifacts,launcher,release,sha256' : 'launcher,sha256';
    if (!cfg || Object.keys(cfg).sort().join(',') !== expectedFields
      || !path.isAbsolute(cfg.launcher ?? '') || !SHA.test(cfg.sha256 ?? '')) {
      throw failure('coding_launcher_config_invalid', 503);
    }
    let releaseArtifacts;
    if (options.requireRelease) {
      const names = ['poteto-qa-cases.json', 'poteto-qa-cases.mjs', 'poteto-qa-probe.mjs', 'run-poteto-qa'];
      if (!path.isAbsolute(cfg.release ?? '') || path.dirname(cfg.launcher) !== cfg.release
        || Object.keys(cfg.artifacts ?? {}).sort().join(',') !== names.join(',')) {
        throw failure('coding_launcher_config_invalid', 503);
      }
      requireProtectedParents(cfg.launcher, ownerUid);
      for (const name of names) {
        const file = path.join(cfg.release, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.uid !== ownerUid || stat.mode & 0o022 || !SHA.test(cfg.artifacts[name] ?? '')
          || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== cfg.artifacts[name]) {
          throw failure('coding_launcher_config_invalid', 503);
        }
      }
      releaseArtifacts = Object.freeze(names.map(name => Object.freeze({
        file: path.join(cfg.release, name), sha256: cfg.artifacts[name],
      })));
    }
    return Object.freeze({ launcher: cfg.launcher, launcherSha256: cfg.sha256, launcherUid: ownerUid,
      ...(releaseArtifacts ? { releaseArtifacts } : {}) });
  } catch (error) {
    if (error.code === 'ENOENT') throw failure('coding_launcher_config_invalid', 503);
    throw error;
  }
}

function verifiedLauncher(launcher, digest, uid, releaseArtifacts) {
  if (uid === 0) requireProtectedParents(launcher);
  const stat = fs.lstatSync(launcher);
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) || !(stat.mode & 0o111)
    || createHash('sha256').update(fs.readFileSync(launcher)).digest('hex') !== digest) {
    throw failure('coding_launcher_unverified');
  }
  if (releaseArtifacts && (!Array.isArray(releaseArtifacts) || releaseArtifacts.length !== 4
    || releaseArtifacts.some(item => {
      try {
        const stat = fs.lstatSync(item.file);
        return !stat.isFile() || stat.uid !== uid || stat.mode & 0o022 || !SHA.test(item.sha256 ?? '')
          || createHash('sha256').update(fs.readFileSync(item.file)).digest('hex') !== item.sha256;
      } catch { return true; }
    }))) throw failure('coding_launcher_unverified');
}

function processGroupGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function sameRun(left, right) {
  return ['machine_id', 'repo', 'account_id', 'branch', 'task_id', 'run_id', 'development_run_id', 'author_task_id', 'failed_qa_run_id', 'criteria_sha256', 'base', 'head', 'pr', 'phase', 'merge_sha', 'merge_tree'].every(key => left[key] === right[key]);
}

function createCodingRunner({
  stateRoot, launcher, launcherSha256, launcherUid = process.getuid(), releaseArtifacts,
  assertCanLaunch = () => {},
} = {}) {
  if (!path.isAbsolute(stateRoot ?? '') || stateRoot === path.parse(stateRoot).root
    || !path.isAbsolute(launcher ?? '') || !SHA.test(launcherSha256 ?? '')) {
    throw failure('coding_launcher_config_invalid', 503);
  }

  function files(identity) {
    if (!UUID.test(identity.task_id ?? '') || !UUID.test(identity.run_id ?? '')) {
      throw failure('coding_identity_invalid', 400);
    }
    const taskRoot = path.join(stateRoot, identity.task_id);
    const root = path.join(taskRoot, identity.run_id);
    return {
      taskRoot, root,
      owner: path.join(taskRoot, 'owner.json'),
      request: path.join(root, 'request.json'),
      state: path.join(root, 'state.json'),
      submitted: path.join(root, 'submitted.json'),
    };
  }

  function inspect(identity) {
    const run = files(identity);
    const saved = readJson(run.request);
    if (!saved) return { status: 'not_found' };
    if (!sameRun(saved, identity)) throw failure('coding_run_identity_conflict');
    const state = readJson(run.state);
    const submitted = readJson(run.submitted);
    if (LIVE.has(state?.status) && submitted?.run_id === identity.run_id) {
      if (processGroupGone(submitted.supervisor_pid)) {
        const latest = readJson(run.state);
        if (latest?.status === 'exited') return latest;
        const ended = { status: 'exited', exit_code: null, error: 'coding_supervisor_lost',
          ...(identity.phase === 'case-author' && latest?.author_feedback ? {author_feedback:latest.author_feedback} : {}) };
        writeJson(run.state, ended);
        return ended;
      }
      if (state.status === 'reserved') return { status: 'submitted' };
    }
    return state ?? { status: 'unknown' };
  }

  function inspectShipping(identity) {
    const { pr, head, base, ...launch } = identity;
    if (!supportsProtectedShipping(launch.repo) || launch.account_id !== 'team6') throw failure('coding_shipping_unconfirmed');
    const run = files(launch);
    if (readJson(run.owner)?.run_id !== launch.run_id || readJson(run.submitted)?.run_id !== launch.run_id
      || inspect(launch).status !== 'running') throw failure('coding_shipping_unconfirmed');

    // Only the protected launcher publishes this file from the CLI final response.
    // Refuse mutable/shared files and never interpret process logs as requests.
    const file = path.join(run.root, 'shipping-request.json');
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      const age = Date.now() - Math.trunc(stat.mtimeMs);
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)
        || stat.size > 1024 || (launch.repo === WORKSPACE_REPO && (age < 0 || age >= WORKSPACE_SHIPPING_WINDOW_MS))) {
        throw failure('coding_shipping_unconfirmed');
      }
      const declaration = JSON.parse(fs.readFileSync(fd, 'utf8'));
      const expected = { action: 'request_merge', task_id: launch.task_id, run_id: launch.run_id, repo: launch.repo, pr, head, base };
      if (!declaration || Object.keys(declaration).length !== Object.keys(expected).length
        || !Object.entries(expected).every(([key, value]) => declaration[key] === value)
        || inspect(launch).status !== 'running') {
        throw failure('coding_shipping_unconfirmed');
      }
      return { status: 'requested' };
    } catch {
      throw failure('coding_shipping_unconfirmed');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  async function start(identity) {
    assertCanLaunch();
    const run = files(identity);
    fs.mkdirSync(run.taskRoot, { recursive: true, mode: 0o700 });
    const admissionLock = path.join(run.taskRoot, 'admission.lock');
    try {
      fs.mkdirSync(admissionLock, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') throw failure('coding_start_unconfirmed');
      throw error;
    }
    try {
      const authority = readJson(run.owner);
      const existing = inspect(identity);
      if (existing.status !== 'not_found') {
        if (['submitted', 'running', 'exited'].includes(existing.status)) return { status: 'already_accepted' };
        throw failure('coding_start_unconfirmed');
      }
      if (authority && !UUID.test(authority.run_id ?? '')) throw failure('coding_start_unconfirmed');
      if (authority) {
        const previousRun = files({ ...identity, run_id: authority.run_id });
        const previousRequest = readJson(previousRun.request);
        const previous = previousRequest ? inspect(previousRequest) : { status: 'unknown' };
        if (!['exited', 'rejected'].includes(previous.status)) throw failure('coding_task_already_running');
      }
      verifiedLauncher(launcher, launcherSha256, launcherUid, releaseArtifacts);
      fs.mkdirSync(run.root, { mode: 0o700 });
      writeJson(run.request, identity);
      // Reserve before spawn. An ambiguous reservation occupies the task after restart.
      writeJson(run.state, { status: 'reserved' });
      writeJson(run.owner, { run_id: identity.run_id });
    } finally {
      fs.rmdirSync(admissionLock);
    }

    let spawned = false;
    try {
      assertCanLaunch();
      const child = spawn(process.execPath, [__filename, run.root, launcher, launcherSha256, String(launcherUid)], {
        detached: true,
        cwd: run.root,
        stdio: 'ignore',
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8',
          ...(process.env.GH_TOKEN ? { GH_TOKEN: process.env.GH_TOKEN } : {}),
        },
      });
      await once(child, 'spawn');
      spawned = true;
      child.unref();
      writeJson(run.submitted, { run_id: identity.run_id, supervisor_pid: child.pid });
      return { status: 'accepted' };
    } catch (error) {
      if (!spawned && readJson(run.state)?.status === 'reserved') writeJson(run.state, { status: 'rejected' });
      throw error;
    }
  }

  function maintenance() {
    const tasks = fs.existsSync(stateRoot) ? fs.readdirSync(stateRoot, { withFileTypes: true }) : [];
    const pending = tasks.filter(task => task.isDirectory() && UUID.test(task.name)).reduce((count, task) => {
      const owner = readJson(path.join(stateRoot, task.name, 'owner.json'));
      if (!UUID.test(owner?.run_id ?? '')) return count + 1;
      const run = files({ task_id: task.name, run_id: owner.run_id });
      const request = readJson(run.request);
      const state = request ? inspect(request) : { status: 'unknown' };
      return count + (['exited', 'rejected'].includes(state.status) ? 0 : 1);
    }, 0);
    return { pending };
  }

  return Object.freeze({ start, inspect, inspectShipping, maintenance });
}

// fd 3 belongs only to the verified case-author launcher. Never parse process logs.
function collectAuthorFeedback(stream, pin, persist) {
  const { validAuthorFeedback } = require('./qa-author-contract.cjs');
  const rows = [];
  let pending = '';
  let total = 0;
  let invalid = false;
  stream.on('error', () => { invalid = true; });
  stream.on('data', chunk => {
    if (invalid) return;
    const remaining = 4096 - total;
    total += chunk.length;
    // Parse complete earlier lines even if the same read contains an oversized tail.
    pending += chunk.subarray(0,remaining).toString('utf8');
    try {
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0,newline);
        pending = pending.slice(newline+1);
        const row = JSON.parse(line);
        // Canonical JSON also prevents duplicate object keys from hiding a rejected value.
        if (JSON.stringify(row)!==line || !validAuthorFeedback(pin,[...rows,row])) {
          invalid = true;
          return;
        }
        rows.push(row);
        persist(rows);
      }
      if (total > 4096) invalid = true;
    } catch { invalid = true; }
  });
  return () => ({ rows, invalid:invalid || pending.length!==0 });
}

// A single bounded diagnostic from the verified launcher. It stays in the local state file.
function collectAuthorDiagnostic(stream) {
  const { validAuthorDiagnostic } = require('./qa-author-contract.cjs');
  const chunks = [];
  let length = 0;
  let invalid = false;
  stream.on('error', () => { invalid = true; });
  stream.on('data', chunk => {
    length += chunk.length;
    if (length > 256) invalid = true;
    if (!invalid) chunks.push(chunk);
  });
  return exitCode => {
    if (invalid || !length) return null;
    const line = Buffer.concat(chunks).toString('utf8');
    if (!line.endsWith('\n')) return null;
    try {
      const value = JSON.parse(line);
      return validAuthorDiagnostic(value, exitCode) && JSON.stringify(value) + '\n' === line ? value : null;
    } catch { return null; }
  };
}

async function supervise(root, launcher, digest, uid) {
  const state = path.join(root, 'state.json');
  fs.writeFileSync(path.join(root, 'supervisor.lock'), '', { mode: 0o600, flag: 'wx' });
  try {
    verifiedLauncher(launcher, digest, uid);
    writeJson(state, { status: 'running' });
    const requestFile = path.join(root, 'request.json');
    const pin = readJson(requestFile);
    if (pin?.phase !== 'case-author') {
      const child = spawn(launcher,[requestFile],{cwd:root,stdio:'ignore'});
      const [exitCode,signal] = await once(child,'exit');
      writeJson(state,{status:'exited',exit_code:exitCode,signal});
      return;
    }

    const child = spawn(launcher,[requestFile],{cwd:root,stdio:['ignore','ignore','ignore','pipe','pipe']});
    const finish = collectAuthorFeedback(child.stdio[3],pin,rows=>{
      writeJson(state,{status:'running',author_protocol:1,author_feedback:rows});
    });
    const readDiagnostic = collectAuthorDiagnostic(child.stdio[4]);
    // close, unlike exit, follows consumption of both private channels.
    const [exitCode,signal] = await once(child,'close');
    const {rows,invalid} = finish();
    const feedback = rows.length ? {author_feedback:rows} : {};
    const inconsistent = exitCode===0 && rows.length && rows.at(-1).kind!=='approved';
    const diagnostic = invalid ? {source:'supervisor',reason:'feedback_invalid'}
      : inconsistent ? {source:'supervisor',reason:'feedback_exit_inconsistent'}
      : (exitCode===87 || exitCode===88) && signal===null ? readDiagnostic(exitCode) : null;
    writeJson(state,{status:'exited',exit_code:invalid || inconsistent ? 87 : exitCode,signal,
      author_protocol:1,...feedback,...(diagnostic && {author_diagnostic:diagnostic})});
  } catch {
    writeJson(state, { status: 'exited', exit_code: null, error: 'coding_launcher_failed' });
  }
}

if (require.main === module) {
  const [, , root, launcher, digest, uid] = process.argv;
  supervise(root, launcher, digest, Number(uid)).catch(() => { process.exitCode = 1; });
}

module.exports = { createCodingRunner, loadCodingLauncher, requireProtectedParents, verifiedLauncher };
