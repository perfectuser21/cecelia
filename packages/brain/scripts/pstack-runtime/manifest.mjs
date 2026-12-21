import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const mirror = new URL('../../src/lib/pstack-releases.json', import.meta.url);

export function readRelease(source, lock) {
  if (lock.repository !== 'perfectuser21/zenithjoy-skills' || lock.profile !== 'cecelia' || !sha(lock.revision)) {
    throw Error('Unexpected skills source');
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args) =>
    execFileSync('git', ['--no-replace-objects', '-C', source, ...args], { encoding: 'utf8', env });
  if (git('cat-file', '-t', lock.revision).trim() !== 'commit') throw Error('Expected skills commit');
  return JSON.parse(git('cat-file', 'blob', lock.revision + ':dev/pstack.lock.json'));
}

function validate({ repository, revision, playbooks, resources, playbooks_tree }) {
  if (
    repository !== 'cursor/plugins' ||
    !sha(revision) ||
    !['investigation', 'feature', 'bug-fix', 'autonomous-run', 'autopilot-full', 'babysit', 'shipping'].every(
      (play) => sha(playbooks[play]),
    ) ||
    Object.entries(playbooks).some(([name, blob]) => !/^[a-z][a-z0-9-]{0,63}$/.test(name) || !sha(blob))
  ) {
    throw Error('Invalid P-Stack release');
  }
  const tree = Buffer.concat(
    Object.keys(playbooks)
      .map((name) => name + '.md')
      .sort()
      .flatMap((file) => [Buffer.from('100644 ' + file + '\0'), Buffer.from(playbooks[file.slice(0, -3)], 'hex')]),
  );
  if (
    createHash('sha1')
      .update('tree ' + tree.length + '\0')
      .update(tree)
      .digest('hex') !== playbooks_tree
  ) {
    throw Error('P-Stack tree mismatch');
  }
  for (const file of [
    'poteto-mode/SKILL.md',
    'poteto-mode/playbooks/investigation.md',
    'sharpen/SKILL.md',
    'unslop/SKILL.md',
  ]) {
    const entry = resources['pstack/skills/' + file];
    if (
      !sha(entry?.sha) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      (file.endsWith('investigation.md') && entry.sha !== playbooks.investigation)
    ) {
      throw Error('Invalid P-Stack resource: ' + file);
    }
  }
}

export function nextMirror({ current, previous }, release) {
  const releases = new Map();
  for (const item of [current, ...previous, release]) {
    validate(item);
    const known = releases.get(item.revision);
    if (known && !isDeepStrictEqual(known, item)) throw Error('P-Stack immutable revision drift');
    releases.set(item.revision, item);
  }
  releases.delete(release.revision);
  return { current: release, previous: [...releases.values()] };
}

function synchronize(mode) {
  if (!['--check', '--write'].includes(mode)) throw Error('Expected --check or --write');
  const source = process.env.SKILLS_SOURCE_DIR || resolve(root, '.skills-source');
  const release = readRelease(source, json(resolve(root, '.skills-source.json')));
  const next = nextMirror(json(mirror), release);
  // The isolated F1 sandbox runs without access to the Brain package.
  const sandbox = new URL('../f1-authority/sandbox.mjs', import.meta.url);
  const original = readFileSync(sandbox, 'utf8');
  const pin = "const poteto='" + release.revision + "';";
  const updated = original.replace(/const poteto='[a-f0-9]{40}';/, pin);
  if (!updated.includes(pin)) throw Error('F1 pin missing');
  for (const [path, data] of [
    [mirror, JSON.stringify(next, null, 2) + '\n'],
    [sandbox, updated],
  ]) {
    if (readFileSync(path, 'utf8') === data) continue;
    if (mode === '--check') throw Error('P-Stack mirror stale: ' + path);
    writeFileSync(path, data);
  }
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../f1-authority/update-source.mjs', import.meta.url)), mode],
    { stdio: 'inherit' },
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) synchronize(process.argv[2]);
