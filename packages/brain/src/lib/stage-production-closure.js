import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';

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

export async function retainedProductionClosure(comparison, ancestor, readBlobs) {
  const { files } = comparison ?? {};
  if (comparison?.status !== 'ahead' || comparison.base_commit?.sha !== ancestor
    || comparison.merge_base_commit?.sha !== ancestor || comparison.behind_by !== 0
    || !Number.isSafeInteger(comparison.ahead_by) || comparison.ahead_by < 1
    || !Array.isArray(files) || (new Set(files.map(file => file?.filename))).size !== files.length
    || files.some(file => file?.status !== 'modified' || !allowedMetadata.has(file.filename))) return false;
  for (const { filename } of files) {
    const [before, after] = await readBlobs(filename);
    if (filename === '.brain-versions') {
      if (!before.endsWith('\n') || !after.startsWith(before)
        || !after.slice(before.length).trimEnd().split('\n').every(line => version.test(line))) return false;
    } else if (!isDeepStrictEqual(normalized(filename, before), normalized(filename, after))) return false;
  }
  return true;
}

export async function verifyStageSuccessor(ancestor, successor) {
  const compare = await run('gh', ['api', `repos/${repo}/compare/${ancestor}...${successor}`, '--jq',
    '{status,base_commit:{sha:.base_commit.sha},merge_base_commit:{sha:.merge_base_commit.sha},ahead_by,behind_by,files:[.files[]|{filename,status}]}'],
  { timeout: 10000, maxBuffer: 65536 });
  const readAt = async (filename, sha) => {
    const { stdout } = await run('gh', ['api', `repos/${repo}/contents/${filename}?ref=${sha}`, '--jq',
      'select(.type=="file" and .encoding=="base64")|.content'], { timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
    if (!stdout.trim()) throw Error('stage_content_unavailable');
    return Buffer.from(stdout, 'base64').toString('utf8');
  };
  return retainedProductionClosure(JSON.parse(compare.stdout), ancestor,
    filename => Promise.all([readAt(filename, ancestor), readAt(filename, successor)]));
}
