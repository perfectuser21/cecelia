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

async function assignUsage(brain, snapshot) {
  const totals = new Map();
  let {partial, unknownBytes} = snapshot;
  const jobs = snapshot.jobs;
  for (let i = 0; i < jobs.length; i += 100) {
    const batch = jobs.slice(i, i + 100);
    try {
      const response = await fetch(brain + '/api/brain/infra-status/studio-owners', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify(batch.map(({id, repo}) => ({id, repo}))),
        redirect:'error', signal:AbortSignal.timeout(5000),
      });
      if (!response.ok) throw Error('assignment_unavailable');
      const roles = await response.json();
      if (!Array.isArray(roles) || roles.length !== batch.length ||
          roles.some(role => role !== null && !ROLES.has(role))) throw Error('invalid_assignments');
      batch.forEach(({bytes}, index) => {
        const role = roles[index];
        if (role === null) unknownBytes += bytes;
        else totals.set(role, (totals.get(role) ?? 0) + bytes);
      });
    } catch {
      partial = true;
      for (const job of jobs.slice(i)) unknownBytes += job.bytes;
      break;
    }
  }
  const agents = Array.from(totals, ([agent, bytes]) => ({agent, bytes}))
    .sort((a, b) => b.bytes - a.bytes || a.agent.localeCompare(b.agent));
  return {agents, unknownBytes, partial};
}

function indexRuns(data, managed, failed) {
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
          const key = task + ':' + job.repo;
          if (!tasks.has(key)) tasks.set(key, {id:task, repo:job.repo});
          const agent = tasks.get(key);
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

async function scanUsage({dataRoot, worktrees, runtime, profileFile = PROFILE, profileUid = 0}, cached, save) {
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
  if (cached) return brain ? assignUsage(brain, cached) : {
    agents:[], unknownBytes:cached.jobs.reduce((n, job) => n + job.bytes, cached.unknownBytes), partial:true,
  };
  const roots = new Set([managed, data, resolve(worktrees), resolve(runtime)].filter(Boolean));
  const owners = data && brain ? indexRuns(data, managed, failed) : new Map();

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
  const jobs = Array.from(totals, ([job, bytes]) => ({...job, bytes}));
  const snapshot = {jobs, unknownBytes, partial};
  if (!partial) save?.(snapshot);
  return assignUsage(brain, snapshot);
}

module.exports = {scanUsage, ROLES};
