import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { hasSuccessfulRelease } from './stage-deployment-history.js';

const run = promisify(execFile);
const repo = 'perfectuser21/cecelia';
const version = /^1\.\d+\.\d+$/u;
const allowedMetadata = new Set([
  '.brain-versions', 'DEFINITION.md', 'package-lock.json', 'packages/brain/DEFINITION.md',
  'packages/brain/VERSION', 'packages/brain/package.json', 'packages/brain/package-lock.json',
]);

function normalized(file, blob) {
  if (file.endsWith('/VERSION')) {
    if (!version.test(blob.trim())) throw Error('invalid_version');
    return '';
  }
  if (file.endsWith('DEFINITION.md')) {
    const line = /^\*\*Brain 版本\*\*: 1\.\d+\.\d+$/mu;
    if (!line.test(blob)) throw Error('invalid_version');
    return blob.replace(line, '');
  }
  const pkg = JSON.parse(blob);
  const manifests = file === 'package-lock.json' ? [pkg.packages?.['packages/brain']]
    : file.endsWith('package-lock.json') ? [pkg, pkg.packages?.['']] : [pkg];
  for (const manifest of manifests) {
    if (!version.test(manifest?.version ?? '')) throw Error('invalid_version');
    delete manifest.version;
  }
  return pkg;
}

function complete(files) {
  return Array.isArray(files) && files.length < 300
    && new Set(files.map(file => file?.filename)).size === files.length
    && files.every(file => typeof file?.filename === 'string' && file.filename
      && ['added', 'removed', 'modified', 'renamed'].includes(file.status)
      && (file.status === 'renamed'
        ? typeof file.previous_filename === 'string' && file.previous_filename
        : file.previous_filename == null));
}

function paths(file) {
  return file.status === 'renamed' ? [file.previous_filename, file.filename] : [file.filename];
}

function ahead(comparison, ancestor) {
  return comparison?.status === 'ahead' && comparison.base_commit?.sha === ancestor
    && comparison.merge_base_commit?.sha === ancestor && comparison.behind_by === 0
    && Number.isSafeInteger(comparison.ahead_by) && comparison.ahead_by > 0;
}

export async function retainedProductionClosure(comparison, ancestor, readBlobs, readOriginal) {
  const files = comparison?.files;
  if (!ahead(comparison, ancestor) || !complete(files)) return false;
  if (files.some(file => paths(file).includes('package.json'))) return false;
  const metadata = files.filter(file => paths(file).some(path => allowedMetadata.has(path)));
  if (metadata.some(file => file.status !== 'modified')) return false;
  if (files.length !== metadata.length) {
    const original = await readOriginal?.();
    if (!complete(original) || !original.length) return false;
    const touched = new Set(original.flatMap(paths));
    if (files.some(file => !allowedMetadata.has(file.filename)
      && paths(file).some(path => touched.has(path)))) return false;
  }
  const checked = await Promise.all(metadata.map(async ({ filename }) => {
    const [before, after] = await readBlobs(filename);
    if (filename === '.brain-versions') {
      return before.endsWith('\n') && after.startsWith(before)
        && after.slice(before.length).trimEnd().split('\n').every(line => version.test(line));
    }
    return isDeepStrictEqual(normalized(filename, before), normalized(filename, after));
  }));
  return checked.every(Boolean);
}

async function compare(base, head) {
  const { stdout } = await run('gh', ['api', `repos/${repo}/compare/${base}...${head}`, '--jq',
    `{status,base_commit:{sha:.base_commit.sha},merge_base_commit:{sha:.merge_base_commit.sha},
      ahead_by,behind_by,first:.commits[0].sha,parents:[.commits[0].parents[].sha],
      files:[.files[]|{filename,status,previous_filename}]}`],
  { timeout: 10000, maxBuffer: 65536 });
  return JSON.parse(stdout);
}

export async function verifyStageSuccessor(ancestor, successor, { base, mergedAt, receipt } = {}) {
  const readOriginal = async () => {
    if (!/^[a-f0-9]{40}$/u.test(base ?? '')) return null;
    if (!await hasSuccessfulRelease(ancestor, successor, { mergedAt, receipt })) return null;
    const original = await compare(base, ancestor);
    return ahead(original, base) && original.ahead_by === 1 && original.first === ancestor
      && isDeepStrictEqual(original.parents, [base]) ? original.files : null;
  };
  const readAt = async (filename, sha) => {
    const { stdout } = await run('gh', ['api', `repos/${repo}/contents/${filename}?ref=${sha}`, '--jq',
      'select(.type=="file" and .encoding=="base64")|.content'], { timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
    if (!stdout.trim()) throw Error('stage_content_unavailable');
    return Buffer.from(stdout, 'base64').toString('utf8');
  };
  return retainedProductionClosure(await compare(ancestor, successor), ancestor,
    filename => Promise.all([readAt(filename, ancestor), readAt(filename, successor)]), readOriginal);
}
