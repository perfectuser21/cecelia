import { execFileSync } from 'node:child_process';

function git(...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15000,
  });
}

function isGate(path) {
  if (/^(?:\.github\/(?:workflows|actions)\/|scripts\/ci\/|packages\/brain\/scripts\/fleet-worker\/)/i.test(path)) return true;
  return !path.startsWith('docs/') &&
    /(?:^|[\/_.-])(?:qa|poteto|independent|merge-gate|coding-merge|coding-pathway|protected-delivery|task-completion-pr)(?:[\/_.-]|$)/i.test(path);
}

function plainText(oid) {
  if (Number(git('cat-file', '-s', oid)) > 65536) return false;
  const text = git('cat-file', 'blob', oid).toString('utf8');
  // 只接受短篇纯文字及标题。富文本、代码、模板和链接交由独立复核。
  return Boolean(text.trim()) && /^[\p{L}\p{N} ,，.。?？!！、（）“”‘’#\r\n]+$/u.test(text)
    && !/(?:^|[\r\n])(?: {4}|[ ]*#!)|\w\.\w/u.test(text);
}

function isNote({ path, oldMode, newMode, oldId, newId, status }) {
  if (!/^docs\/(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/)*[a-zA-Z0-9][a-zA-Z0-9_-]*\.(?:md|txt)$/.test(path)
      || newMode !== '100644') return false;
  if (status === 'A' && oldMode === '000000') return plainText(newId);
  return status === 'M' && oldMode === '100644' && plainText(oldId) && plainText(newId);
}

function classify(base, head) {
  for (const id of [base, head]) {
    if (!/^[a-f0-9]{40}$/.test(id) || git('cat-file', '-t', id).toString().trim() !== 'commit') {
      throw Error('invalid_commit');
    }
  }
  try { git('merge-base', '--is-ancestor', base, head); }
  catch (e) {
    if (e.status === 1) throw Error('base_not_ancestor');
    throw e;
  }
  const raw = git('diff-tree', '-r', '-z', '--raw', '--no-commit-id', '--no-abbrev',
    '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', base, head, '--');
  if (!raw.length) throw Error('empty_diff');
  const fields = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw Error('invalid_diff');
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) {
    const row = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([ADMT])$/.exec(fields[i]);
    if (!row || !fields[i + 1]) throw Error('invalid_diff');
    const [, oldMode, newMode, oldId, newId, status] = row;
    changes.push({ path: fields[i + 1], oldMode, newMode, oldId, newId, status });
  }
  let route = 'independent';
  if (changes.some(change => isGate(change.path))) route = 'self-repair';
  else if (changes.length <= 20 && changes.every(isNote)) route = 'deterministic';
  return { shadow: true, base, head, route, changedFiles: changes.length };
}

const args = process.argv.slice(2);
const ci = args[0] === '--ci-shadow';
if (ci) args.shift();
try {
  if (args.length !== 2) throw Error('invalid_arguments');
  process.stdout.write(JSON.stringify(classify(...args)) + '\n');
} catch (error) {
  const recognized = ['invalid_arguments', 'invalid_commit', 'empty_diff', 'base_not_ancestor', 'invalid_diff'];
  const reason = recognized.includes(error.message) ? error.message : 'unverified_diff';
  const report = { shadow: true, route: 'independent', reason };
  if (ci && ['base_not_ancestor', 'empty_diff'].includes(reason)) {
    process.stdout.write(JSON.stringify({ ...report, base: args[0], head: args[1] }) + '\n');
  } else {
    process.stderr.write(JSON.stringify(report) + '\n');
    process.exitCode = 1;
  }
}
