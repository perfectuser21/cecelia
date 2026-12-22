import fs from 'node:fs';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { codingStageReceipt } from '../../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import policy from '../coding-runner.cjs';
import author from '../qa-author-contract.cjs';

const id = randomUUID();
const result = codingStageReceipt(id);
const { repo, pr_number: pr, actor, head_sha: head } = result.ship_candidate;
const base = 'b'.repeat(40), branch = 'cp-direct';
const selection = result.coding_pathway_selection;
selection.acceptance = selection.acceptance.slice(0, 1);
result.coding_pathway_stage_verification.pending_criteria = [];
const task = { id, result, status: 'in_progress', task_type: 'dev', executor_kind: 'headed-session',
  claimed_by: actor, payload: { repo: 'cecelia', work_kind: 'coding_mutation', headed_manual: 'true',
    base_sha: base, branch, routing_receipt_id: randomUUID() } };
const pin = { repo, pr, base, head, task_id: id, run_id: randomUUID(), development_run_id: null,
  criteria_sha256: author.criteriaDigest(selection.acceptance) };
const file = (name, data) => {
  const path = process.cwd() + '/' + name;
  fs.writeFileSync(path, data, { mode: 0o600 });
  return path;
};
const token = file('token', randomUUID());
const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
file('profile', JSON.stringify({ actor: 'qa', brain_url: 'https://brain.invalid', github_token_file: token,
  brain_token_file: token, signing_key_file: file('key', key), scratch_root: process.cwd(),
  codex_bin: process.execPath, codex_auth: { mode: 'api-only', home: process.cwd() }, model: 'offline' }));
file('pin', JSON.stringify(pin));

policy.requireProtectedParents = () => {};
policy.loadCodingLauncher = () => ({ launcher: '/fixture/probe' });
const manifest = fileURLToPath(new URL('../../../../../probe/poteto-qa-cases.json', import.meta.url));
const { realpathSync, statSync, readFileSync } = fs;
fs.realpathSync = (path, ...args) => path === manifest ? '/fixture-manifest' : realpathSync(path, ...args);
fs.statSync = (path, ...args) => path === '/fixture-manifest' ? { uid: 0, mode: 0o444 } : statSync(path, ...args);
fs.readFileSync = (path, ...args) => path === '/fixture-manifest'
  ? JSON.stringify({ repo, image: 'sha256:' + 'c'.repeat(64) }) : readFileSync(path, ...args);
globalThis.fetch = async url => {
  if (url.hostname === 'brain.invalid') {
    if (url.pathname.endsWith('/authority')) return Response.json({ ...pin, verdict: 'pass', authority: null });
    if (url.pathname.endsWith('/' + id)) return Response.json(task);
  }
  if (url.hostname !== 'api.github.com') throw Error('unexpected request');
  if (url.pathname === '/repos/' + repo) return Response.json({ full_name: repo, default_branch: 'main' });
  if (url.pathname.endsWith('/git/ref/heads/main')) return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha: base } });
  if (url.pathname.endsWith('/pulls/' + pr)) return Response.json({ number: pr, state: 'open', draft: false, merged: false,
    head: { sha: head, ref: branch, repo: { full_name: repo } }, base: { sha: base, ref: 'main', repo: { full_name: repo } } });
  throw Error('unexpected request');
};

childProcess.execFile = (bin, args, options, callback) => {
  if (bin === '/usr/bin/git' && args[2] === 'init') return callback(null, '', '');
  if (bin === '/usr/bin/git' && args[2] === 'fetch') process.stdout.write(JSON.stringify(args.slice(-3)));
  callback(Error('offline'));
};
syncBuiltinESMExports();
