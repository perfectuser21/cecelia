import { createHash } from 'node:crypto';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

export const TOONFLOW_LINK_REVIEW_PENDING = 'toonflow_link_review_pending';
const { TOONFLOW } = managedRepositories;
const DOC = 'CONTRIBUTING.md';
const ROOT_DOC = /^[A-Za-z0-9_-]{1,100}\.md$/u;
const SHA = /^[a-f0-9]{40}$/u;
const ACTOR = 'brain-toonflow-link-review';

export function reviewLinkLabels(value) {
  const labels = value?.labels;
  return Object.keys(value ?? {}).length === 1 && Array.isArray(labels) && labels.length > 0 && labels.length <= 12
    && new Set(labels).size === labels.length && labels.every(label => typeof label === 'string' && label.trim() === label
      && label.length > 0 && label.length <= 100 && !/[[\]\r\n]/u.test(label)) ? labels : null;
}

async function readDocument(readGitHub, commit, path, expectedSha, marked) {
  const file = await readGitHub(`repos/${TOONFLOW.repo}/contents/${path}?ref=${commit}`);
  if (file?.type !== 'file' || file.path !== path || file.encoding !== 'base64' || file.sha !== expectedSha
    || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 256 * 1024
    || typeof file.content !== 'string' || file.content.length > 360000) throw Error('toonflow_link_review_document_unconfirmed');
  const content = Buffer.from(file.content, 'base64');
  const hash = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
  if (content.length !== file.size || hash !== file.sha) throw Error('toonflow_link_review_blob_unconfirmed');
  return { tokens: marked.lexer(content.toString('utf8')), sha: file.sha };
}

function visibleInline(tokens) {
  return tokens.map(token => {
    if (token.type === 'html') return '';
    if (token.tokens) return visibleInline(token.tokens);
    return token.text ?? '';
  }).join('');
}

function anchors(tokens, marked) {
  const used = new Set();
  marked.walkTokens(tokens, token => {
    if (token.type !== 'heading') return;
    const base = visibleInline(token.tokens).toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
    let slug = base;
    for (let suffix = 1; used.has(slug); suffix++) slug = `${base}-${suffix}`;
    used.add(slug);
  });
  return used;
}

function linkTarget(tokens, label, marked) {
  const destinations = [];
  marked.walkTokens(tokens, token => {
    if (token.type === 'link' && visibleInline(token.tokens) === label) destinations.push(token.href);
  });
  if (new Set(destinations).size !== 1) return null;
  const [path, anchor, extra] = destinations[0].split('#');
  const file = path ? path.replace(/^\.\//u, '') : DOC;
  if (!ROOT_DOC.test(file) || !anchor || extra !== undefined) return null;
  try { return { file, anchor: decodeURIComponent(anchor) }; } catch { return null; }
}

export async function verifyToonflowLinks({ readGitHub, merge, labels }) {
  const { marked } = await import('marked');
  const root = await readGitHub(`repos/${TOONFLOW.repo}/git/trees/${merge.merge_tree}`);
  if (root?.sha !== merge.merge_tree || root.truncated !== false || !Array.isArray(root.tree)) {
    throw Error('toonflow_link_review_tree_unconfirmed');
  }
  const files = new Map(root.tree.filter(entry => entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)
    && ROOT_DOC.test(entry.path ?? '') && SHA.test(entry.sha ?? '')).map(entry => [entry.path, entry.sha]));
  const source = files.has(DOC) ? await readDocument(readGitHub, merge.merge_sha, DOC, files.get(DOC), marked) : null;
  const documents = new Map([[DOC, source]]);
  const checks = [];
  for (const label of labels) {
    const target = source && linkTarget(source.tokens, label, marked);
    if (!target || !files.has(target.file)) {
      checks.push({ label, status: 'failed', reason: 'link_target_missing' });
      continue;
    }
    if (!documents.has(target.file)) {
      documents.set(target.file, await readDocument(readGitHub, merge.merge_sha, target.file, files.get(target.file), marked));
    }
    const document = documents.get(target.file);
    checks.push({ label, ...target, blob: document.sha, status: anchors(document.tokens, marked).has(target.anchor) ? 'passed' : 'failed' });
  }
  const verdict = checks.every(check => check.status === 'passed') ? 'pass' : 'fail';
  return { actor: ACTOR, repo: TOONFLOW.repo, ...merge, source_blob: source?.sha ?? null, checks, verdict };
}
