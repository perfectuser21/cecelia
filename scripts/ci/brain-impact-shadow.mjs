import { execFileSync } from 'node:child_process';
import { directorChanged } from '../../packages/brain/src/lib/director-inputs.js';

const [before, target] = process.argv.slice(2);
if (![before, target].every(sha => /^[a-f0-9]{40}$/.test(sha))) process.exit(1);

const git = (...args) => execFileSync('git', args, { timeout: 1500, maxBuffer: 4 * 1024 * 1024 });
const inputs = new Set();
const copies = new Set();
const consumers = {
  dependencies: /^(packages\/brain\/)?package(-lock)?\.json$/,
  runtime: /^packages\/brain\/(src\/|config\/|server\.js$)|^docs\/instruction-book\//,
  database: /^packages\/brain\/migrations\//,
  build: /^(packages\/brain\/Dockerfile(\.dockerignore)?|\.dockerignore|\.gitattributes|scripts\/(brain-build\.sh|lib\/brain-candidate-docker\.sh))$/,
  host: /^(scripts\/(brain-|ops\/|lib\/brain-|deploy\/)|docker-compose[.\w-]*\.ya?ml$|packages\/workflows\/)/,
  skills: /^(\.skills-source\.json|scripts\/(ensure-skills-source\.sh|skills-source\.py|skill-manifest\.sh))$/,
  workflows: /^packages\/workflows\//,
  pipeline: /^(\.github\/workflows\/|scripts\/ci\/)/,
  director: /^(packages\/mcp-readonly\/(director\.js|package\.json|src\/(director.*|redact)\.js)|scripts\/deploy\/director-host\.sh)$/,
  dashboard: /^apps\/dashboard\//,
  document: /^(\.prd|\.dod|DoD)\.md$/,
};

for (const sha of [before, target]) {
  try {
    const dockerfile = git('show', sha + ':packages/brain/Dockerfile').toString();
    for (const line of dockerfile.split('\n')) {
      if (!/^\s*(COPY|ADD)\s/i.test(line) || /^COPY --from=deps /.test(line)) continue;
      const sources = line.trim().split(/\s+/).slice(1, -1);
      if (!line.startsWith('COPY ') || !sources.length || sources.some(s => !/^[\w.][\w./-]*$/.test(s))) {
        inputs.add('unknown');
      } else {
        for (const source of sources) copies.add(source.replace(/\/$/, ''));
      }
    }
  } catch {
    inputs.add('unknown');
  }
}

const changes = git('diff', '--no-ext-diff', '--no-renames', '--raw', '-z', before, target, '--');
const entries = new TextDecoder('utf-8', { fatal: true }).decode(changes).split('\0');
for (let i = 0; i < entries.length - 1; i += 2) {
  const path = entries[i + 1];
  const matches = Object.keys(consumers).filter(key => consumers[key].test(path));
  if ([...copies].some(source => path === source || path.startsWith(source + '/'))) matches.push('image');
  if (!matches.length || !/^:(100644|100755|000000) (100644|100755|000000) /.test(entries[i])) inputs.add('unknown');
  for (const match of matches) inputs.add(match);
}

let director = 'unknown';
try {
  director = directorChanged(before, target, process.cwd()) ? 'changed' : 'unchanged';
  if (director === 'changed') inputs.add('director');
} catch {
  inputs.add('unknown');
}
const rebuild = ['image', 'dependencies', 'runtime', 'database', 'build'].some(key => inputs.has(key));
process.stdout.write(JSON.stringify({
  inputs: [...inputs].sort(), director,
  ...(inputs.has('dashboard') && { dashboard: 'delivery_unverified' }),
  brain: rebuild ? 'rebuild' : 'unproven',
  host: inputs.has('host') || inputs.has('skills') ? 'review' : 'unproven',
  revision_changed: before !== target,
}));
