#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CASE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const WORKER_GID = 450;
const REGISTER_FIELDS = 'argv,candidate_revision,case_id,criterion,fixture,repo,task_id';
const REGISTER_RUNTIME_FIELDS = 'argv,candidate_revision,case_id,criterion,fixture,repo,runtime,task_id';
export const POSTGRES_PROFILE = 'postgres-1g';
export const BRAIN_SOURCE_PROFILE = 'brain-source-dependencies/v1';
export const CECELIA_QA_REPO = 'perfectuser21/cecelia';
export const TOONFLOW_QA_REPO = 'perfectuser21/zenithjoy-toonflow';
export const WORKSPACE_QA_REPO = 'perfectuser21/zenithjoy-workspace';
const READ_FIELDS = 'candidate_revision,criterion,repo,task_id';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = reason => { throw new Error(`poteto_qa_case_${reason}`); };
const exactFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields;

const workspaceHandoffCases = Object.freeze([
  {
    id: 'workspace-protected-handoff-red-green', mode: 'red-green',
    criterion: 'Workspace 开发入口说明记录已登记候选的 L3 后独立验收与原任务回执查询，且引用现有自动触发流程。',
  },
  {
    id: 'workspace-protected-handoff-keep-green', mode: 'keep-green',
    criterion: 'Workspace 开发入口继续保留已登记候选的 L3 后独立验收说明和原任务回执查询。',
  },
]);
const workspaceHandoffOutputs = ['poteto-workspace-handoff:satisfied\n', 'poteto-workspace-handoff:unsatisfied\n'];

// 用例字节随受保护 Worker release 固定，仓库快照只提供待检查的文件内容。
const workspaceHandoffFixture = String.raw`const fs = require('node:fs');
let instructions;
try {
  const fd = fs.openSync('AGENTS.md', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) process.exit(125);
    instructions = fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
} catch { process.exit(125); }
const sections = instructions.split(/^## P-Stack 候选交付[ \t]*\r?$/m);
const handoff = sections[1]?.split(/^## /m)[0];
const expectations = [
  /L3 Code Gate/,
  /\[签名验收(?:试点)?\]\(\.github\/workflows\/workspace-poteto-qa-pilot\.yml\)/,
  /poteto\/independent-e2e-v1/,
  /原任务.*独立签名回执/,
];
const exactHead = /当前\s*(?:PR\s*的?\s*)?(?:完整|40\s*位)\s*(?:提交\s*)?SHA/.test(handoff)
  || (/核对当前\s*PR\s*的基线和提交/.test(handoff)
    && /确认当前提交\s*SHA\s*的\s*\x60?poteto\/independent-e2e-v1\x60?\s*通过/.test(handoff));
const exit = sections.length === 2 && exactHead && expectations.every(check => check.test(handoff)) ? 0 : 1;
process.stdout.write(${JSON.stringify(workspaceHandoffOutputs)}[exit]);
process.exitCode = exit;
`;

const toonflowContributingCases = [
  {
    id: 'toonflow-protected-contributing-red-green', mode: 'red-green',
    criterion: '贡献指南的本地开发准备段能直接进入 Toonflow 现有中央开发技能步骤。',
  },
  {
    id: 'toonflow-protected-contributing-keep-green', mode: 'keep-green',
    criterion: 'Toonflow 贡献指南的本地开发准备段继续保留中央开发技能直达入口。',
  },
];
const toonflowContributingOutputs = [
  'poteto-toonflow-contributing:satisfied\n',
  'poteto-toonflow-contributing:unsatisfied\n',
];

const toonflowContributingFixture = String.raw`const fs = require('node:fs');
function readDocument(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) process.exit(125);
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
function section(document, title) {
  const lines = [];
  let fence;
  for (const line of document.replace(/<!--[^]*?(?:-->|$)/g, '').split(/\r?\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
    } else if (marker) {
      fence = marker[1];
    } else {
      lines.push(line);
    }
  }
  const headings = lines.flatMap((line, index) => line.trimEnd() === '## ' + title ? [index] : []);
  if (headings.length !== 1) return '';
  const start = headings[0] + 1;
  const end = lines.findIndex((line, index) => index >= start && /^ {0,3}#{1,2}\s/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}
let passed;
try {
  const guide = section(readDocument('CONTRIBUTING.md'), '准备开发环境');
  const skills = section(readDocument('AGENTS.md'), '中央开发技能');
  const scripts = fs.lstatSync('scripts', { throwIfNoEntry: false });
  const setup = scripts?.isDirectory() && fs.lstatSync('scripts/ensureCodingSkillsSource.sh', { throwIfNoEntry: false });
  const visibleGuide = guide.replace(/(\x60+)[^\n]*?\1(?!\x60)/g, ' ');
  const directLink = /^[-*] +[^\n]*?(?<![!\\])\[[^\]\n]+\]\((?:\.\/)?AGENTS\.md#中央开发技能\)/m;
  passed = directLink.test(visibleGuide) && skills.includes('\x60bash scripts/ensureCodingSkillsSource.sh\x60')
    && skills.includes('\x60.claude/skills/dev/SKILL.md\x60') && setup?.isFile() && Boolean(setup.mode & 0o111);
} catch { process.exit(125); }
const exit = passed ? 0 : 1;
process.stdout.write(${JSON.stringify(toonflowContributingOutputs)}[exit]);
process.exitCode = exit;
`;

const protectedCaseFamilies = [
  { repo: WORKSPACE_QA_REPO, cases: workspaceHandoffCases,
    fixture: workspaceHandoffFixture, outputs: workspaceHandoffOutputs },
  { repo: TOONFLOW_QA_REPO, cases: toonflowContributingCases,
    fixture: toonflowContributingFixture, outputs: toonflowContributingOutputs },
];

const MARKDOWN_HEADING = 'protected-markdown-heading-added-v1';
const MARKDOWN_CRITERION = /^独立验收：(AGENTS|CONTRIBUTING|README)\.md 新增可见标题「([\p{L}\p{N}][\p{L}\p{N} _-]{0,79})」$/u;
const headingOutput = ['poteto-markdown-heading:present\n', 'poteto-markdown-heading:absent\n'];

function markdownHeadingCriterion(repo, criterion) {
  if (![CECELIA_QA_REPO, WORKSPACE_QA_REPO, TOONFLOW_QA_REPO].includes(repo) || typeof criterion !== 'string') return null;
  const result = MARKDOWN_CRITERION.exec(criterion);
  return result && result[2] === result[2].trim() ? { file: result[1] + '.md', title: result[2] } : null;
}

export function markdownHeadingFixture({ file, title, level }) {
  const marks = level ? '#{' + level + '}' : '#{1,6}';
  return String.raw`const fs = require('node:fs');
const target = ${JSON.stringify({ file, title })};
let source;
try {
  const fd = fs.openSync(target.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const state = fs.fstatSync(fd);
    if (!state.isFile() || state.size > 65536) process.exit(125);
    source = fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
} catch (error) {
  if (error.code !== 'ENOENT') process.exit(125);
  source = '';
}
let fence = null;
let comment = false;
let headings = 0;
for (const line of source.split(/\r?\n/)) {
  const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
  if (fence) {
    if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    continue;
  }
  if (comment || line.includes('<!--')) {
    const start = comment ? 0 : line.indexOf('<!--') + 4;
    comment = !line.slice(start).includes('-->');
    continue;
  }
  if (marker) { fence = marker[1]; continue; }
  if (/^ {0,3}</.test(line)) process.exit(125);
  const heading = /^ {0,3}${marks}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
  if (heading?.[1] === target.title) headings += 1;
}
const exit = headings > 0 ? 0 : 1;
process.stdout.write(${JSON.stringify(headingOutput)}[exit]);
process.exitCode = exit;`;
}

export function isBoundProtectedCriterion(repo, criterion) {
  return markdownHeadingCriterion(repo, criterion) !== null;
}

export function protectedCaseDefinition(id, repo, criterion) {
  if (id === MARKDOWN_HEADING && markdownHeadingCriterion(repo, criterion)) {
    return { repo, criterion, id, mode: 'red-green', outputs: headingOutput };
  }
  for (const family of protectedCaseFamilies) {
    const selected = family.cases.find(item => item.id === id);
    if (selected) return { repo: family.repo, ...selected, outputs: family.outputs };
  }
}

export function selectProtectedCase(repo, criterion, image, binding) {
  const heading = markdownHeadingCriterion(repo, criterion);
  if (heading) {
    if (!UUID.test(binding?.task_id ?? '') || !SHA.test(binding?.candidate_revision ?? '')) return undefined;
    const fixtureBytes = Buffer.from(markdownHeadingFixture(heading));
    return { id: MARKDOWN_HEADING, criterion, argv: ['node', '/poteto-qa-case'], fixtureBytes,
      fixture_sha256: hash(fixtureBytes), recipe: { mode: 'red-green', image },
      binding: [repo, binding.task_id, criterion, binding.candidate_revision] };
  }
  const family = protectedCaseFamilies.find(item => item.repo === repo);
  const selected = family?.cases.find(item => item.criterion === criterion);
  if (!selected) return undefined;
  const { id, mode } = selected;
  const fixtureBytes = Buffer.from(family.fixture);
  return { id, criterion, argv: ['node', '/poteto-qa-case'], fixtureBytes,
    fixture_sha256: hash(fixtureBytes), recipe: { mode, image } };
}

export function isBuiltInQaRepository(repo) {
  return [CECELIA_QA_REPO, WORKSPACE_QA_REPO, TOONFLOW_QA_REPO].includes(repo);
}

function validateKey(value, lookupRegisteredRepo) {
  if (!exactFields(value, READ_FIELDS) || typeof value.repo !== 'string'
    || (!isBuiltInQaRepository(value.repo) && lookupRegisteredRepo?.(value.repo)?.repo !== value.repo)
    || !UUID.test(value.task_id ?? '') || !SHA.test(value.candidate_revision ?? '')
    || typeof value.criterion !== 'string' || value.criterion.length === 0
    || value.criterion.trim() !== value.criterion) fail('request_invalid');
  return value;
}

const validImage = image => typeof image === 'string' && /^sha256:[a-f0-9]{64}$/.test(image);
export function validBrainSourceRuntime(runtime, binding, argv) {
  return exactFields(runtime, 'base,image,profile') && runtime.profile === BRAIN_SOURCE_PROFILE
    && validImage(runtime.image) && binding.repo === CECELIA_QA_REPO
    && typeof runtime.base === 'string' && SHA.test(runtime.base) && runtime.base !== binding.candidate_revision
    && Array.isArray(argv) && argv.length === 2 && argv[0] === 'node' && argv[1] === '/poteto-qa-case';
}

const validRuntime = (value, binding, argv) => (exactFields(value, 'image,profile')
  && value.profile === POSTGRES_PROFILE && validImage(value.image)) || validBrainSourceRuntime(value, binding, argv);

function validateRegistration(value, lookupRegisteredRepo) {
  const runtimeRequest = exactFields(value, REGISTER_RUNTIME_FIELDS) && validRuntime(value.runtime, value, value.argv);
  if (!exactFields(value, REGISTER_FIELDS) && !runtimeRequest) fail('request_invalid');
  validateKey({ repo: value.repo, task_id: value.task_id, criterion: value.criterion,
    candidate_revision: value.candidate_revision }, lookupRegisteredRepo);
  if (!CASE_ID.test(value.case_id ?? '') || !Array.isArray(value.argv) || value.argv.length === 0
    || value.argv.some(item => typeof item !== 'string' || item.length === 0 || item.includes('\0'))
    || typeof value.fixture !== 'string' || !path.isAbsolute(value.fixture)) fail('request_invalid');
  return value;
}

function keyFor(value) {
  return hash(JSON.stringify([value.repo, value.task_id, value.criterion, value.candidate_revision]));
}

export function casePin(item) {
  const payload = [item.id ?? null, item.argv, item.fixture_sha256];
  if (item.runtime) {
    const runtime = [item.runtime.profile, item.runtime.image];
    if (item.runtime.profile === BRAIN_SOURCE_PROFILE) runtime.push(item.runtime.base);
    payload.push(runtime);
  }
  if (item.recipe) payload.push(['protected-case/v1', item.recipe.mode, item.recipe.image]);
  if (item.binding) payload.push(['protected-case-binding/v1', ...item.binding]);
  return hash(JSON.stringify(payload));
}

function fsyncFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function fsyncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function assertProtected(directory, ownerUid) {
  const direct = fs.lstatSync(directory);
  if (direct.isSymbolicLink()) fail('root_unprotected');
  const resolved = fs.realpathSync(directory);
  const stat = fs.lstatSync(resolved);
  if (!stat.isDirectory() || stat.uid !== ownerUid || stat.mode & 0o027) fail('root_unprotected');
  return resolved;
}

function makeWorkerReadable(target, ownerUid, readerGid, mode) {
  fs.chownSync(target, ownerUid, readerGid);
  fs.chmodSync(target, mode);
}

function assertProtectedParents(directory, ownerUid) {
  let current = fs.realpathSync(directory);
  for (;;) {
    const stat = fs.statSync(current);
    if (!stat.isDirectory() || ![0, ownerUid].includes(stat.uid) || stat.mode & 0o022) fail('root_unprotected');
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function readFixture(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > 65536) fail('fixture_invalid');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function parseEntry(bytes) {
  if (bytes.length > 65536) fail('entry_invalid');
  try { return JSON.parse(bytes); } catch { fail('entry_invalid'); }
}

export function activatePotetoQaRelease({ release, profile, getuid = process.getuid, ownerUid = 0,
  readerGid = WORKER_GID }) {
  if (getuid() !== ownerUid) fail('unauthorized');
  if (!path.isAbsolute(release) || !path.isAbsolute(profile)) fail('request_invalid');
  const resolved = assertProtected(release, ownerUid);
  const files = ['run-poteto-qa', 'poteto-qa-probe.mjs', 'poteto-qa-cases.mjs', 'poteto-qa-cases.json'];
  const digests = new Map();
  for (const name of files) {
    const file = path.join(resolved, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch { fail('release_invalid'); }
    if (!stat.isFile() || stat.uid !== ownerUid || stat.mode & 0o022
      || (name === 'run-poteto-qa' && !(stat.mode & 0o100))) fail('release_invalid');
    digests.set(name, hash(fs.readFileSync(file)));
  }
  const parent = assertProtected(path.dirname(profile), ownerUid);
  makeWorkerReadable(resolved, ownerUid, readerGid, 0o750);
  for (const name of files) makeWorkerReadable(path.join(resolved, name), ownerUid, readerGid,
    name === 'run-poteto-qa' ? 0o750 : 0o640);
  makeWorkerReadable(parent, ownerUid, readerGid, 0o750);
  const active = { release: resolved, launcher: path.join(resolved, 'run-poteto-qa'),
    sha256: digests.get('run-poteto-qa'), artifacts: Object.fromEntries(digests) };
  const temporary = path.join(parent, `.poteto-qa-active-${randomUUID()}`);
  fs.writeFileSync(temporary, `${JSON.stringify(active)}\n`, { mode: 0o600, flag: 'wx' });
  makeWorkerReadable(temporary, ownerUid, readerGid, 0o640);
  fsyncFile(temporary);
  fs.renameSync(temporary, profile);
  fsyncDirectory(parent);
  return active;
}

export function createPotetoQaCaseRegistry({ root, getuid = process.getuid, ownerUid = 0,
  readerGid = WORKER_GID, lookupRegisteredRepo,
  onReadGeneration = () => {}, readRetries = 4, writeRetries = 20,
  wait = milliseconds => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds),
  protectParents = true }) {
  if (!path.isAbsolute(root) || !Number.isInteger(readRetries) || readRetries < 1) fail('configuration_invalid');

  function authorize() {
    if (getuid() !== ownerUid) fail('unauthorized');
  }

  function ensureRoot() {
    authorize();
    if (protectParents) assertProtectedParents(path.dirname(root), ownerUid);
    fs.mkdirSync(root, { recursive: true, mode: 0o750 });
    makeWorkerReadable(root, ownerUid, readerGid, 0o750);
    if (protectParents) assertProtectedParents(root, ownerUid);
    return assertProtected(root, ownerUid);
  }

  function read(keyInput) {
    const key = validateKey(keyInput, lookupRegisteredRepo);
    const resolvedRoot = assertProtected(root, ownerUid);
    if (protectParents) assertProtectedParents(resolvedRoot, ownerUid);
    const name = keyFor(key);
    const directory = path.join(resolvedRoot, name);
    if (!fs.existsSync(directory)) fail('unknown');
    assertProtected(directory, ownerUid);
    for (let attempt = 0; attempt < readRetries; attempt += 1) {
      let before;
      try { before = fs.readFileSync(path.join(directory, 'current'), 'utf8'); } catch { continue; }
      const generation = before.trim();
      if (!UUID.test(generation)) continue;
      onReadGeneration({ attempt, generation });
      let entry;
      try { entry = parseEntry(fs.readFileSync(path.join(directory, generation, 'entry.json'), 'utf8')); } catch { continue; }
      let after;
      try { after = fs.readFileSync(path.join(directory, 'current'), 'utf8'); } catch { continue; }
      if (before !== after) continue;
      const expectedKey = { repo: entry.registration?.repo, task_id: entry.registration?.task_id,
        criterion: entry.registration?.criterion, candidate_revision: entry.registration?.candidate_revision };
      if (expectedKey.repo !== key.repo || expectedKey.task_id !== key.task_id
        || expectedKey.criterion !== key.criterion
        || expectedKey.candidate_revision !== key.candidate_revision || entry.key !== name
        || entry.generation !== generation || entry.registration?.case_id !== entry.case?.id
        || entry.registration?.case_pin?.kind !== 'sha256'
        || (Object.hasOwn(entry.case, 'runtime') && !validRuntime(entry.case.runtime, expectedKey, entry.case.argv))
        || entry.registration.case_pin.value !== casePin(entry.case)) fail('entry_invalid');
      const fixture = readFixture(path.join(directory, generation, 'fixture'));
      if (hash(fixture) !== entry.case.fixture_sha256) fail('fixture_changed');
      return entry;
    }
    fail('read_retry_exhausted');
  }

  function makeExistingGenerationReadable(directory) {
    const current = path.join(directory, 'current');
    const generation = fs.readFileSync(current, 'utf8').trim();
    if (!UUID.test(generation)) fail('entry_invalid');
    const published = assertProtected(path.join(directory, generation), ownerUid);
    for (const name of ['fixture', 'entry.json']) {
      const file = path.join(published, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.uid !== ownerUid || stat.mode & 0o022) fail('entry_invalid');
      makeWorkerReadable(file, ownerUid, readerGid, 0o640);
    }
    makeWorkerReadable(published, ownerUid, readerGid, 0o750);
    makeWorkerReadable(current, ownerUid, readerGid, 0o640);
    fsyncDirectory(directory);
  }

  function register(input) {
    authorize();
    const value = validateRegistration(input, lookupRegisteredRepo);
    const fixture = readFixture(value.fixture);
    const resolvedRoot = ensureRoot();
    const key = keyFor(value);
    const directory = path.join(resolvedRoot, key);
    fs.mkdirSync(directory, { recursive: true, mode: 0o750 });
    makeWorkerReadable(directory, ownerUid, readerGid, 0o750);
    assertProtected(directory, ownerUid);
    const lock = path.join(directory, '.write-lock');
    let locked = false;
    for (let attempt = 0; attempt < writeRetries; attempt += 1) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); locked = true; break; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        wait(5);
      }
    }
    if (!locked) fail('write_retry_exhausted');
    try {
    const generation = randomUUID();
    const caseItem = { id: value.case_id, criterion: value.criterion, argv: value.argv,
      fixture: path.join(directory, generation, 'fixture'), fixture_sha256: hash(fixture),
      ...(value.runtime && { runtime: { profile: value.runtime.profile, image: value.runtime.image,
        ...(value.runtime.profile === BRAIN_SOURCE_PROFILE && { base: value.runtime.base }) } }) };
    const entry = { schema_version: 'poteto-qa-registration/v1', key, generation,
      case: caseItem, registration: { repo: value.repo, task_id: value.task_id,
        criterion: value.criterion, candidate_revision: value.candidate_revision,
        case_id: value.case_id, case_pin: { kind: 'sha256', value: casePin(caseItem) } } };
    if (fs.existsSync(path.join(directory, 'current'))) {
      makeExistingGenerationReadable(directory);
      const existing = read({ repo: value.repo, task_id: value.task_id, criterion: value.criterion,
        candidate_revision: value.candidate_revision });
      const comparable = current => ({ case: { ...current.case, fixture: null }, registration: current.registration });
      if (JSON.stringify(comparable(existing)) === JSON.stringify(comparable(entry))) return existing;
      fail('conflict');
    }
    const temporary = path.join(directory, `.new-${generation}`);
    const published = path.join(directory, generation);
    fs.mkdirSync(temporary, { mode: 0o700 });
    const fixtureFile = path.join(temporary, 'fixture');
    fs.writeFileSync(fixtureFile, fixture, { mode: 0o600, flag: 'wx' });
    const publishedEntry = { ...entry, case: { ...entry.case, fixture: path.join(published, 'fixture') } };
    fs.writeFileSync(path.join(temporary, 'entry.json'), `${JSON.stringify(publishedEntry)}\n`, { mode: 0o600, flag: 'wx' });
    makeWorkerReadable(temporary, ownerUid, readerGid, 0o750);
    makeWorkerReadable(fixtureFile, ownerUid, readerGid, 0o640);
    makeWorkerReadable(path.join(temporary, 'entry.json'), ownerUid, readerGid, 0o640);
    fsyncFile(fixtureFile);
    fsyncFile(path.join(temporary, 'entry.json'));
    fsyncDirectory(temporary);
    fs.renameSync(temporary, published);
    const pointer = path.join(directory, `.current-${generation}`);
    fs.writeFileSync(pointer, `${generation}\n`, { mode: 0o600, flag: 'wx' });
    makeWorkerReadable(pointer, ownerUid, readerGid, 0o640);
    fsyncFile(pointer);
    fs.renameSync(pointer, path.join(directory, 'current'));
    fsyncDirectory(directory);
    return read({ repo: value.repo, task_id: value.task_id, criterion: value.criterion,
      candidate_revision: value.candidate_revision });
    } finally {
      fs.rmdirSync(lock);
    }
  }

  return { root, read, register };
}

function cliInput(file) {
  const bytes = fs.readFileSync(file, 'utf8');
  if (Buffer.byteLength(bytes) > 65536) fail('request_invalid');
  try { return JSON.parse(bytes); } catch { fail('request_invalid'); }
}

async function main() {
  try {
    if (process.argv.length !== 5 || !['activate', 'register', 'read'].includes(process.argv[2])) fail('request_invalid');
    const input = cliInput(process.argv[4]);
    const lookupRegisteredRepo = process.argv[2] !== 'activate' && !isBuiltInQaRepository(input.repo)
      ? (await import('./poteto-qa-probe.mjs')).readRegisteredQaRepository : undefined;
    const result = process.argv[2] === 'activate'
      ? (exactFields(input, 'release') && typeof input.release === 'string'
        ? activatePotetoQaRelease({ release: input.release, profile: process.argv[3] })
        : fail('request_invalid'))
      : createPotetoQaCaseRegistry({ root: process.argv[3], lookupRegisteredRepo })[process.argv[2]](input);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const reason = String(error?.message ?? '');
    process.stderr.write(`${/^poteto_qa_case_[a-z_]+$/.test(reason) ? reason : 'poteto_qa_case_unconfirmed'}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
