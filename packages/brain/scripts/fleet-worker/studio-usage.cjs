'use strict';

const fs = require('node:fs');
const path = require('node:path');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const PROVIDERS = new Set(['codex', 'claude', 'grok']);

function readAttempt(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_048_576) throw Error('invalid_attempt');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function scanUsage({ dataRoot, worktrees, runtime }) {
  const totals = new Map();
  const directories = new Set();
  const hardLinks = new Set();
  const owners = new Map();
  let partial = false;
  const deadline = performance.now() + 90_000;
  let remaining = 1_000_000;

  function directory(root) {
    try {
      if (!path.isAbsolute(root) || !fs.lstatSync(root).isDirectory()) throw Error('invalid_root');
      const real = fs.realpathSync.native(root);
      if (real !== path.parse(real).root) return real;
    } catch {}
    partial = true;
    return null;
  }

  const data = directory(dataRoot);
  const trees = directory(worktrees);
  const runs = directory(runtime);
  const roots = new Set([data, trees, runs].filter(Boolean));
  const state = data && path.join(data, 'state');
  try {
    if (state && fs.lstatSync(state).isDirectory()) {
      for (const name of fs.readdirSync(state)) {
        const id = path.basename(name, '.json');
        if (!name.endsWith('.json') || !UUID.test(id)) continue;
        try {
          const record = readAttempt(path.join(state, name));
          const workspace = record.workspace;
          if (record.worker_id !== 'us-mac-m4' || record.attempt_id !== id
            || !UUID.test(record.run_id) || !PROVIDERS.has(record.provider)
            || workspace?.owner?.attempt_id !== id || workspace.owner.run_id !== record.run_id
            || workspace.path !== path.join(worktrees, id)) continue;
          if (workspace.admin_path !== path.join(worktrees, '.admin', id + '.git')) continue;
          if (trees) {
            owners.set(path.join(trees, id), record.provider);
            owners.set(path.join(trees, '.admin', id + '.git'), record.provider);
          }
          if (runs) owners.set(path.join(runs, id), record.provider);
        } catch {
          partial = true;
        }
      }
    } else partial = true;
  } catch (error) {
    if (error.code !== 'ENOENT') partial = true;
  }

  function visit(file, agent, depth, device) {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (device !== undefined && stat.dev !== device) {
        partial = true;
        return;
      }
      if (stat.isDirectory()) {
        const key = `${stat.dev}:${stat.ino}`;
        if (directories.has(key)) return;
        directories.add(key);
        if (depth > 96) {
          partial = true;
          return;
        }
        const owner = roots.has(file) ? null : owners.get(file) ?? agent;
        const dir = fs.opendirSync(file);
        try {
          for (let entry; (entry = dir.readSync());) {
            if (remaining-- <= 0 || performance.now() > deadline) {
              partial = true;
              break;
            }
            visit(path.join(file, entry.name), owner, depth + 1, stat.dev);
          }
        } finally {
          dir.closeSync();
        }
      } else if (stat.isFile()) {
        if (stat.nlink > 1n) {
          const key = `${stat.dev}:${stat.ino}`;
          if (hardLinks.has(key)) return;
          hardLinks.add(key);
          agent = null;
        }
        const bytes = Number(stat.blocks) * 512;
        totals.set(agent, (totals.get(agent) ?? 0) + bytes);
      }
    } catch {
      partial = true;
    }
  }
  for (const root of roots) visit(root, null, 0);
  const unknownBytes = totals.get(null) ?? 0;
  totals.delete(null);
  const agents = Array.from(totals, ([agent, bytes]) => ({ agent, bytes }))
    .sort((a, b) => b.bytes - a.bytes || a.agent.localeCompare(b.agent));
  return { agents, unknownBytes, partial };
}

module.exports = { scanUsage };
