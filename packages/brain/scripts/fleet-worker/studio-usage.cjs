'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TOONFLOW, WORKSPACE_REPO } = require('./managed-coding-repositories.cjs');

const PROFILE = '/usr/local/etc/cecelia/poteto-runner.json';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ROLES = new Set(['cto', 'cpo', 'coo', 'cfo', 'cmo', 'vp_research', 'vp_qa', 'vp_knowledge', 'vp_agent_ops', 'ciso']);

function protectedRecord(file, uid) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.mode & 0o022 || stat.size > 16384) {
      throw Error('untrusted_record');
    }
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function directory(root) {
  if (!path.isAbsolute(root) || !fs.lstatSync(root).isDirectory()) throw Error('invalid_root');
  const real = fs.realpathSync.native(root);
  if (real === path.parse(real).root) throw Error('invalid_root');
  return real;
}

async function readAssignment(brain, id) {
  const response = await fetch(brain + '/api/brain/tasks/' + id, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw Error('task_read_failed');
  const task = await response.json();
  if (task?.id !== id) return null;
  const role = task.assigned_to ?? task.owner_role;
  if (!ROLES.has(role) || (task.owner_role && task.owner_role !== role)) return null;
  return {role, repo:task.payload?.base_repo ?? task.payload?.repo};
}

async function indexRuns(data, managed, brain, failed) {
  const owners = new Map();
  const tasks = new Map();
  function bind(dir, agent) {
    owners.set(dir, owners.has(dir) && owners.get(dir) !== agent ? null : agent);
  }
  function children(dir) {
    try {
      if (fs.lstatSync(dir).isDirectory()) return fs.readdirSync(dir, {withFileTypes:true})
        .filter(entry => entry.isDirectory() && UUID.test(entry.name)).map(entry => entry.name);
    } catch (error) {
      if (error.code !== 'ENOENT') failed();
    }
    return [];
  }

  for (const family of ['coding-runs', 'poteto-qa-runs']) {
    const root = path.join(data, family);
    for (const task of children(root)) {
      const taskDir = path.join(root, task);
      for (const run of children(taskDir)) {
        const runDir = path.join(taskDir, run);
        try {
          const job = protectedRecord(path.join(runDir, 'request.json'), process.getuid());
          if (job.machine_id !== 'us-mac-m4' || job.task_id !== task || job.run_id !== run
              || typeof job.repo !== 'string' || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(job.repo)) continue;
          if (!tasks.has(task)) tasks.set(task, await readAssignment(brain, task));
          const assignment = tasks.get(task);
          const repos = [job.repo, 'https://github.com/' + job.repo];
          if (job.repo.startsWith('perfectuser21/')) repos.push(job.repo.split('/')[1]);
          const agent = assignment && (!assignment.repo || repos.includes(assignment.repo)) ? assignment.role : null;
          bind(runDir, agent);
          if (family !== 'coding-runs' || !managed) continue;
          if (job.repo === WORKSPACE_REPO || job.repo === TOONFLOW.repo) {
            const group = job.repo === WORKSPACE_REPO ? 'workspace-managed' : 'toonflow-managed';
            bind(path.join(managed, group, task), agent);
          } else {
            bind(path.join(managed, 'registered-products', job.repo, task, run), agent);
          }
        } catch {
          failed();
        }
      }
    }
  }
  return owners;
}

async function scanUsage({dataRoot, worktrees, runtime, profileFile = PROFILE, profileUid = 0}) {
  const totals = new Map();
  const hardLinks = new Set();
  let partial = false;
  const failed = () => { partial = true; };
  function resolve(root) {
    try { return directory(root); }
    catch { failed(); return null; }
  }
  const data = resolve(dataRoot);
  let managed, brain;
  try {
    const config = protectedRecord(profileFile, profileUid);
    managed = resolve(config.worktree_root);
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]{1,5}$/.test(config.brain_url)) throw Error('invalid_brain');
    brain = config.brain_url;
  } catch {
    failed();
  }
  const roots = new Set([managed, data, resolve(worktrees), resolve(runtime)].filter(Boolean));
  const owners = data && brain ? await indexRuns(data, managed, brain, failed) : new Map();

  const reportDir = data && path.join(data, 'studio-disk');
  function visit(file, owner, device) {
    try {
      const stat = fs.lstatSync(file, {bigint:true});
      if (device !== undefined && stat.dev !== device) return failed();
      if (stat.isFile()) {
        if (stat.nlink > 1n) {
          const key = stat.dev + ':' + stat.ino;
          if (hardLinks.has(key)) return;
          hardLinks.add(key);
          owner = null;
        }
        totals.set(owner, (totals.get(owner) ?? 0) + Number(stat.blocks) * 512);
      } else if (stat.isDirectory()) {
        const agent = owners.has(file) ? owners.get(file) : owner;
        const dir = fs.opendirSync(file, {bufferSize:256});
        try {
          for (let entry; (entry = dir.readSync());) {
            const child = path.join(file, entry.name);
            if (!roots.has(child) && child !== reportDir) visit(child, agent, stat.dev);
          }
        } finally {
          dir.closeSync();
        }
      }
    } catch {
      failed();
    }
  }

  for (const root of roots) visit(root, null);
  const unknownBytes = totals.get(null) ?? 0;
  totals.delete(null);
  const agents = Array.from(totals, ([agent, bytes]) => ({agent, bytes}))
    .sort((a, b) => b.bytes - a.bytes || a.agent.localeCompare(b.agent));
  return {agents, unknownBytes, partial};
}

module.exports = {scanUsage, ROLES};
