#!/usr/bin/env node
import {isDeepStrictEqual} from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { casePin, createPotetoQaCaseRegistry, CECELIA_QA_REPO, selectProtectedCase,
  isBuiltInQaRepository, protectedCaseDefinition, WORKSPACE_QA_REPO, TOONFLOW_QA_REPO } from './poteto-qa-cases.mjs';
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CASE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const REQUEST_FIELDS = 'candidate_revision,criteria,qa_run_id,repo,revision,stdin,stdin_sha256,task_id';
export const POTETO_QA_REGISTRY_ROOT = '/usr/local/var/cecelia/poteto-qa-registrations';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export const F1_LAYERS=Object.freeze(['scripted','unexpected_observation','exploration']);
export const F1_SUPPORT_PATHS=Object.freeze(['packages/brain/scripts/f1-authority/runtime.mjs','packages/brain/scripts/f1-authority/sandbox.mjs']);
const text=value=>typeof value==='string'&&value.trim().length>0;
const matches=(pattern,value)=>typeof value==='string'&&pattern.test(value);
export function validF1Authority(authority){
 return authority?.schema_version==='f1-authority/v1'&&matches(DIGEST,authority.digest)
  &&matches(SHA,authority.revision)&&matches(DIGEST,authority.source_set_sha256)&&matches(DIGEST,authority.contract_sha256)
  &&['activity_id','workflow_id','capability_id','activity_version_id','workflow_version_id'].every(key=>matches(UUID,authority[key]))
  &&Array.isArray(authority.layers)&&authority.layers.length===3
  &&authority.layers.every((item,index)=>item.layer===F1_LAYERS[index]&&text(item.case_id)&&text(item.criterion)
   &&typeof item.driver_path==='string'&&/^[A-Za-z0-9_./-]+$/.test(item.driver_path)
   &&!item.driver_path.startsWith('/')&&!item.driver_path.split('/').some(part=>!part||part==='.'||part==='..')&&matches(DIGEST,item.content_sha256))
  &&new Set(authority.layers.map(item=>item.case_id)).size===3&&new Set(authority.layers.map(item=>item.criterion)).size===3
  &&(authority.support_files===undefined||Array.isArray(authority.support_files)&&authority.support_files.length===2
   &&authority.support_files.every((item,index)=>item?.path===F1_SUPPORT_PATHS[index]&&matches(DIGEST,item.content_sha256)));
}

export function parseF1DriverReport(stdout,layer,input,exitCode){
 let report;
 try{if(!Buffer.isBuffer(stdout)||!stdout.length||stdout.length>1024*1024)throw Error();report=JSON.parse(stdout.toString('utf8'));}catch{throw Error('poteto_qa_f1_driver_report_invalid');}
 if(report?.schema_version!=='f1-driver-result/v1'||report.layer!==layer.layer||report.scope!=='isolated-backend-http-pg'
  ||report.input_sha256!==input.stdin_sha256||report.status!==(exitCode===0?'PASS':'FAIL')
  ||!Array.isArray(report.trace)||!report.trace.length||report.trace.length>1000
  ||report.trace.some(item=>!item||!text(item.action)||!Object.hasOwn(item,'observed')||item.observed===null)){
  throw Error('poteto_qa_f1_driver_report_invalid');
 }
 return report;
}

export function f1LayerObservation(authority,layer,input,exitCode,stdout,stderr){
 if(!validF1Authority(authority)||!authority.layers.includes(layer))throw Error('poteto_qa_f1_authority_invalid');
 return {authority_digest:authority.digest,layer:layer.layer,case_id:layer.case_id,criterion:layer.criterion,
  driver_path:layer.driver_path,content_sha256:layer.content_sha256,revision:input.revision,
  input_sha256:input.stdin_sha256,qa_run_id:input.qa_run_id,exit_code:exitCode,
  artifact_sha256:hash(JSON.stringify({exit_code:exitCode,stdout_sha256:hash(stdout),stderr_sha256:hash(stderr)}))};
}

const fail = reason => { throw new Error(`poteto_qa_probe_${reason}`); };

async function systemCommand(bin, args, options = {}) {
  const { input, ...execOptions } = options;
  return new Promise(resolve => {
    const child = execFile(bin, args, {
      encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 90000, ...execOptions,
    }, (error, stdout, stderr) => resolve({ code: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
      stdout: Buffer.from(stdout ?? ''), stderr: Buffer.from(stderr ?? '') }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function collect(stream, limit, abort) {
  const chunks = [];
  let length = 0;
  stream.on('data', chunk => {
    length += chunk.length;
    if (length > limit) abort();
    else chunks.push(chunk);
  });
  return () => Buffer.concat(chunks);
}

async function systemStreamArchive({ sourceBin, sourceArgs, targetBin, targetArgs }) {
  return new Promise(resolve => {
    const source = spawn(sourceBin, sourceArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const target = spawn(targetBin, targetArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    let sourceCode = null;
    let targetCode = null;
    let finished = false;
    const abort = () => { source.kill('SIGKILL'); target.kill('SIGKILL'); };
    const sourceStderr = collect(source.stderr, 1024 * 1024, abort);
    const stdout = collect(target.stdout, 4 * 1024 * 1024, abort);
    const stderr = collect(target.stderr, 4 * 1024 * 1024, abort);
    const timer = setTimeout(abort, 90000);
    target.stdin.on('error', () => { if (!source.stdout.readableEnded) source.kill('SIGKILL'); });
    source.stdout.pipe(target.stdin);
    const done = () => {
      if (finished || sourceCode === null || targetCode === null) return;
      finished = true;
      clearTimeout(timer);
      resolve({ sourceCode, code: targetCode, stdout: stdout(),
        stderr: Buffer.concat([sourceStderr(), stderr()]) });
    };
    source.on('error', () => { sourceCode = -1; target.stdin.destroy(); done(); });
    target.on('error', () => { targetCode = -1; source.kill('SIGKILL'); done(); });
    source.on('close', code => { sourceCode = Number.isInteger(code) ? code : -1; done(); });
    target.on('close', code => {
      targetCode = Number.isInteger(code) ? code : -1;
      if (!source.stdout.readableEnded) source.kill('SIGKILL');
      done();
    });
  });
}

function validateManifest(manifest, lookupRegisteredRepo) {
  const v1 = manifest?.schema_version === 'poteto-qa-cases/v1';
  const v3 = manifest?.schema_version === 'poteto-qa-cases/v3';
  const registered = !isBuiltInQaRepository(manifest?.repo) && lookupRegisteredRepo(manifest?.repo);
  const registrationOnly = manifest?.repo !== CECELIA_QA_REPO;
  const validCase = item => item && !Object.hasOwn(item, 'runtime')
    && (v1 ? item.id === undefined || CASE_ID.test(item.id) : CASE_ID.test(item.id ?? ''))
    && typeof item.criterion === 'string' && item.criterion.trim() === item.criterion && item.criterion.length > 0
    && Array.isArray(item.argv) && item.argv.length > 0
    && item.argv.every(value => typeof value === 'string' && value.length > 0 && !value.includes('\0'))
    && typeof item.fixture === 'string' && item.fixture.startsWith('/') && DIGEST.test(item.fixture_sha256 ?? '');
  const validPin = pin => pin && Object.keys(pin).sort().join(',') === 'kind,value'
    && pin.kind === 'sha256' && DIGEST.test(pin.value ?? '');
  const validRegistration = item => item && Object.keys(item).sort().join(',')
      === 'candidate_revision,case_id,case_pin,criterion,repo,task_id'
    && item.repo === manifest.repo && UUID.test(item.task_id ?? '') && SHA.test(item.candidate_revision ?? '')
    && typeof item.criterion === 'string' && item.criterion.trim() === item.criterion && item.criterion.length > 0
    && CASE_ID.test(item.case_id ?? '') && validPin(item.case_pin);
  const registrations = manifest?.registrations;
  const registrationKeys = v3 && Array.isArray(registrations)
    ? registrations.map(item => [item.repo, item.task_id, item.criterion, item.candidate_revision].join('\0')) : [];
  if (!['poteto-qa-cases/v1', 'poteto-qa-cases/v2', 'poteto-qa-cases/v3'].includes(manifest?.schema_version)
    || (!isBuiltInQaRepository(manifest.repo) && (!registered || registered.repo !== manifest.repo
      || registered.image !== manifest.image || registered.repository !== manifest.repository))
    || (registrationOnly && (!v3 || manifest.cases?.length !== 0 || registrations?.length !== 0))
    || typeof manifest.repository !== 'string' || !manifest.repository.startsWith('/')
    || !/^sha256:[a-f0-9]{64}$/.test(manifest.image ?? '')
    || !Array.isArray(manifest.cases) || (!registrationOnly && manifest.cases.length === 0) || !manifest.cases.every(validCase)
    || new Set(manifest.cases.map(item => item.criterion)).size !== manifest.cases.length
    || (!v1 && new Set(manifest.cases.map(item => item.id)).size !== manifest.cases.length)
    || (v3 && (!Array.isArray(registrations) || !registrations.every(validRegistration)
      || new Set(registrationKeys).size !== registrationKeys.length))) fail('manifest_invalid');
  if(manifest.f1_authority!==undefined){
    if(registrationOnly||!validF1Authority(manifest.f1_authority)||!manifest.f1_authority.support_files||!manifest.f1_authority.layers.every(layer=>{
      const item=manifest.cases.find(item=>item.criterion===layer.criterion);
      return item&&['layer','case_id','driver_path','content_sha256'].every(key=>item[key]===layer[key])
        &&item.fixture_sha256===layer.content_sha256;
    }))fail('f1_manifest_invalid');
  }
}

function requireRootProtected(file) {
  const resolved = fs.realpathSync(file);
  for (let current = resolved; current !== path.parse(current).root; current = path.dirname(current)) {
    const stat = fs.statSync(current);
    if (stat.uid !== 0 || stat.mode & 0o022) fail('profile_unprotected');
  }
  return resolved;
}

function protectedManifest(file) {
  const resolved = requireRootProtected(file);
  const bytes = fs.readFileSync(resolved, 'utf8');
  if (Buffer.byteLength(bytes) > 65536) fail('manifest_invalid');
  try { return JSON.parse(bytes); } catch { fail('manifest_invalid'); }
}

const REGISTERED_PROFILES = '/usr/local/etc/cecelia/poteto-qa-repositories.json';
const REPO = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9][a-z0-9._-]*$/i;

function validBranch(value) {
  return typeof value === 'string' && value.length <= 255 && !value.startsWith('-') && value !== '@'
    && !value.includes('..') && !value.includes('@{') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));
}

export function readRegisteredQaRepository(repo, readProfile = protectedManifest) {
  if (typeof repo !== 'string' || !REPO.test(repo) || isBuiltInQaRepository(repo)) return null;
  let directory;
  try { directory = readProfile(REGISTERED_PROFILES); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!directory || Object.keys(directory).sort().join(',') !== 'repositories,schema_version'
    || directory.schema_version !== 'poteto-qa-repositories/v1' || !Array.isArray(directory.repositories)) fail('manifest_invalid');
  const names = new Set();
  const checkouts = new Set();
  for (const row of directory.repositories) {
    if (!row || Object.keys(row).sort().join(',') !== 'base_branch,image,repo,repository'
      || typeof row.repo !== 'string' || !REPO.test(row.repo) || isBuiltInQaRepository(row.repo.toLowerCase())
      || names.has(row.repo.toLowerCase()) || !validBranch(row.base_branch)
      || typeof row.repository !== 'string' || !path.isAbsolute(row.repository) || row.repository === '/'
      || row.repository.endsWith('/') || path.normalize(row.repository) !== row.repository || row.repository.includes('\0')
      || checkouts.has(row.repository) || (typeof row.image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(row.image))) fail('manifest_invalid');
    names.add(row.repo.toLowerCase());
    checkouts.add(row.repository);
  }
  return directory.repositories.find(row => row.repo === repo) ?? null;
}

export function selectPotetoQaManifest(repo, { legacyFile, workspaceFile, toonflowFile }, readManifest = protectedManifest) {
  if (!isBuiltInQaRepository(repo)) {
    const registered = readRegisteredQaRepository(repo, readManifest);
    if (!registered) fail('request_invalid');
    return { schema_version: 'poteto-qa-cases/v3', repo, repository: registered.repository,
      image: registered.image, cases: [], registrations: [] };
  }
  const file = { [WORKSPACE_QA_REPO]: workspaceFile, [TOONFLOW_QA_REPO]: toonflowFile, [CECELIA_QA_REPO]: legacyFile }[repo];
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('manifest_invalid');
  const manifest = readManifest(file);
  if (manifest?.repo !== repo) fail('manifest_invalid');
  return manifest;
}

export function readCaseAuthorQaManifest(repo) {
  const release = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  return selectPotetoQaManifest(repo, {
    legacyFile: path.join(release, 'probe', 'poteto-qa-cases.json'),
    workspaceFile: path.join(release, 'probe', 'workspace-cases.json'),
  });
}

export function manifestHasQaCase(manifest, key) {
  if (manifest.schema_version === 'poteto-qa-cases/v3') {
    return manifest.registrations?.some(item => item.repo === key.repo && item.task_id === key.task_id
      && item.criterion === key.criterion && item.candidate_revision === key.candidate_revision);
  }
  return manifest.cases?.some(item => item.criterion === key.criterion);
}

async function main() {
  const input = fs.readFileSync(0, { encoding: 'utf8', flag: 'r' });
  if (Buffer.byteLength(input) > 1024 * 1024) fail('request_invalid');
  const request = JSON.parse(input);
  const manifest = selectPotetoQaManifest(request?.repo, {
    legacyFile: process.env.CECELIA_POTETO_QA_CASES ?? '/usr/local/etc/cecelia/poteto-qa-cases.json',
    workspaceFile: process.env.CECELIA_POTETO_QA_WORKSPACE_CASES
      ?? '/usr/local/etc/cecelia/poteto-qa-workspace-cases.json',
    toonflowFile: '/usr/local/etc/cecelia/poteto-qa-toonflow-cases.json',
  });
  manifest.cases?.forEach(item => requireRootProtected(item.fixture));
  const builtInRegistry = manifest.repo === CECELIA_QA_REPO && fs.existsSync(POTETO_QA_REGISTRY_ROOT)
    ? POTETO_QA_REGISTRY_ROOT : undefined;
  const registrationRoot = process.env.CECELIA_POTETO_QA_REGISTRATIONS ?? builtInRegistry;
  const loadRegistration = registrationRoot
    ? createPotetoQaCaseRegistry({ root: registrationRoot, lookupRegisteredRepo: readRegisteredQaRepository }).read : undefined;
  const report = await createPotetoQaProbe({ manifest, loadRegistration })(request);
  process.stdout.write(JSON.stringify({ ...report,
    observations: report.observations.map(item => ({ ...item, bytes: item.bytes.toString('base64') })) }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    const code = String(error?.message ?? '').split(':', 1)[0];
    const safe = /^poteto_qa_probe_(?:coverage_missing|manifest_invalid|credential_unavailable|fixture_changed|registration_unavailable|recipe_observation_unconfirmed|runtime_oom|repository_origin_untrusted|revision_sync_failed|revision_unavailable)$/.test(code)
      ? code : 'poteto_qa_probe_unconfirmed';
    process.stderr.write(`${safe}\n`);
    process.exitCode = 1;
  });
}

function validateRequest(input, manifest, loadRegistration) {
  const hasF1 = input && Object.hasOwn(input, 'f1_authority');
  const fields = hasF1 ? REQUEST_FIELDS.replace('criteria,', 'criteria,f1_authority,') : REQUEST_FIELDS;
  if (!input || Object.keys(input).sort().join(',') !== fields || input.repo !== manifest.repo
    || !SHA.test(input.revision ?? '') || !SHA.test(input.candidate_revision ?? '')
    || !UUID.test(input.qa_run_id ?? '') || !UUID.test(input.task_id ?? '')
    || typeof input.stdin !== 'string' || Buffer.byteLength(input.stdin) > 1024 * 1024
    || !DIGEST.test(input.stdin_sha256 ?? '') || hash(input.stdin) !== input.stdin_sha256) fail('request_invalid');
  if (!Array.isArray(input.criteria) || input.criteria.length === 0
    || input.criteria.some(item => !item || Object.keys(item).sort().join(',') !== 'criterion'
      || typeof item.criterion !== 'string' || !item.criterion.trim())
    || new Set(input.criteria.map(item => item.criterion)).size !== input.criteria.length) fail('criteria_untrusted');
  if(hasF1&&(!validF1Authority(input.f1_authority)||!isDeepStrictEqual(input.f1_authority,manifest.f1_authority)
    ||!input.f1_authority.layers.every(layer=>input.criteria.some(item=>item.criterion===layer.criterion))))fail('f1_authority_untrusted');
  const cases = new Map(manifest.cases.map(item => [item.id, item]));
  const legacyCases = new Map(manifest.cases.map(item => [item.criterion, item]));
  return input.criteria.map(({ criterion }) => {
    if (input.f1_authority?.layers.some(layer => layer.criterion === criterion)) {
      const selected = legacyCases.get(criterion);
      return { ...selected, registration: { case_pin: { kind: 'sha256', value: casePin(selected) } } };
    }
    const protectedCase = selectProtectedCase(input.repo, criterion, manifest.image, input);
    if (protectedCase) return { ...protectedCase,
      registration: { case_pin: { kind: 'sha256', value: casePin(protectedCase) } } };

    if (loadRegistration) {
      let entry;
      try { entry = loadRegistration({ repo: input.repo, task_id: input.task_id, criterion,
        candidate_revision: input.candidate_revision }); } catch (error) {
        if (error?.message === 'poteto_qa_case_fixture_changed') fail('fixture_changed');
        if (error?.message !== 'poteto_qa_case_unknown') fail('registration_unavailable');
      }
      if (entry) {
        const { registration, case: testCase } = entry;
        if (input.repo !== CECELIA_QA_REPO && (registration?.repo !== input.repo
          || registration.task_id !== input.task_id || registration.criterion !== criterion
          || registration.candidate_revision !== input.candidate_revision || !testCase
          || registration.case_id !== testCase.id || registration.case_pin?.kind !== 'sha256'
          || registration.case_pin.value !== casePin(testCase)
          || (!isBuiltInQaRepository(input.repo) && testCase.runtime && testCase.runtime.image !== manifest.image))) fail('registration_mismatch');
        return { ...testCase, criterion, registration };
      }
    }
    if (manifest.schema_version !== 'poteto-qa-cases/v3') {
      const selected = legacyCases.get(criterion);
      if (!selected) fail(`coverage_missing:${criterion}`);
      return { ...selected, registration: { case_pin: { kind: 'sha256', value: casePin(selected) } } };
    }
    const registration = manifest.registrations.find(item => item.repo === input.repo
      && item.task_id === input.task_id && item.criterion === criterion
      && item.candidate_revision === input.candidate_revision);
    const selected = registration && cases.get(registration.case_id);
    if (!selected) fail(`coverage_missing:${criterion}`);
    const validPin = registration.case_pin.value === casePin(selected);
    if (!validPin) fail('registration_mismatch');
    return { ...selected, criterion, registration };
  });
}

const QA_GITHUB_TOKEN_FILE = '/usr/local/etc/cecelia/poteto-qa-github-token';

export function registeredQaFetchEnvironment(baseEnv, repo, tokenFile) {
  if (!REPO.test(repo) || !path.isAbsolute(tokenFile) || /[\0\r\n']/.test(tokenFile)) fail('credential_unavailable');
  // Git 在管道内取得票据，进程参数和环境只引用固定的凭据文件。
  const helper = [
    '!f() { [ "$1" = get ] || return 0;',
    'protocol= host= target=; while IFS= read -r line && [ -n "$line" ]; do case "$line" in',
    'protocol=*) protocol=${line#protocol=} ;; host=*) host=${line#host=} ;; path=*) target=${line#path=} ;; esac; done;',
    `[ "$protocol" = https ] && [ "$host" = github.com ] && [ "$target" = '${repo}.git' ] || return 0;`,
    `printf 'username=x-access-token\\npassword='; /bin/cat '${tokenFile}'; printf '\\n'; }; f`,
  ].join(' ');
  const entries = [
    ['credential.helper', ''], ['credential.useHttpPath', 'true'],
    [`credential.https://github.com/${repo}.git.helper`, helper],
    ['http.followRedirects', 'false'], ['http.sslVerify', 'true'], ['core.hooksPath', '/dev/null'],
  ];
  const env = { ...baseEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

function managedFetchEnvironment(env, repo) {
  requireRootProtected(path.dirname(QA_GITHUB_TOKEN_FILE));
  const stat = fs.lstatSync(QA_GITHUB_TOKEN_FILE);
  if (!stat.isFile() || ![0, process.getuid()].includes(stat.uid) || stat.mode & 0o077) fail('credential_unavailable');
  return registeredQaFetchEnvironment(env, repo, QA_GITHUB_TOKEN_FILE);
}

export function createPotetoQaProbe({ manifest, command = systemCommand, streamArchive = systemStreamArchive,
  readFile = fs.readFileSync, loadRegistration, lookupRegisteredRepo = readRegisteredQaRepository,
  registeredFetchEnv = managedFetchEnvironment,
  git = '/usr/bin/git', docker = '/opt/homebrew/bin/docker' }) {
  validateManifest(manifest, lookupRegisteredRepo);
  return async input => {
    const cases = validateRequest(input, manifest, loadRegistration);
    const gitEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' };
    const canonicalOrigin = `https://github.com/${manifest.repo}.git`;
    const origin = await command(git, ['-C', manifest.repository, 'remote', 'get-url', 'origin'], { env: gitEnv });
    const originText = Buffer.from(origin.stdout ?? '').toString('utf8').trim();
    const trustedOrigins = new Set([canonicalOrigin, canonicalOrigin.slice(0, -4),
      `git@github.com:${manifest.repo}.git`, `git@github.com:${manifest.repo}`]);
    if (origin.code !== 0 || !trustedOrigins.has(originText)) fail('repository_origin_untrusted');
    const fetchEnv = isBuiltInQaRepository(input.repo) ? gitEnv : registeredFetchEnv(gitEnv, input.repo);
    const fetched = await command(git, ['-C', manifest.repository, 'fetch', '--no-tags', '--force',
      canonicalOrigin, input.revision], { env: fetchEnv });
    if (fetched.code !== 0) fail('revision_sync_failed');
    const fixtures = cases.map(item => {
      const bytes = item.fixtureBytes ?? readFile(item.fixture);
      if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 65536
        || hash(bytes) !== item.fixture_sha256) fail('fixture_changed');
      return bytes;
    });

    const support=[];
    if(input.f1_authority){
      for(const layer of input.f1_authority.layers){
        const source=await command(git,['-C',manifest.repository,'show',`${input.f1_authority.revision}:${layer.driver_path}`]);
        if(source.code!==0||!Buffer.isBuffer(source.stdout)||hash(source.stdout)!==layer.content_sha256)fail('f1_driver_source_changed');
      }
      let supportBytes=0;
      for(const file of input.f1_authority.support_files){
        const source=await command(git,['-C',manifest.repository,'show',`${input.f1_authority.revision}:${file.path}`]);
        if(source.code!==0||!Buffer.isBuffer(source.stdout)||!source.stdout.length
          ||(supportBytes+=source.stdout.length)>65536||hash(source.stdout)!==file.content_sha256)fail('f1_support_source_changed');
        support.push(source.stdout.toString('base64'));
      }
      const encodedBytes=support.reduce((sum,value)=>sum+value.length,0)+Math.max(...fixtures.map(bytes=>bytes.toString('base64').length))
        +Buffer.from(input.stdin).toString('base64').length+Buffer.byteLength(JSON.stringify(input.f1_authority));
      if(encodedBytes>128*1024)fail('f1_payload_too_large');
    }

    const observations = [];
    for (let index = 0; index < cases.length; index += 1) {
      const testCase = cases[index];
      const runtime = testCase.runtime;
      const memory = runtime ? '1g' : '512m';
      const image = runtime?.image ?? manifest.image;
      const name = `poteto-qa-${input.qa_run_id}-${input.revision.slice(0, 12)}-${index}`;
      const layer = input.f1_authority?.layers.find(item => item.criterion === testCase.criterion);
      const f1Case = Boolean(layer);
      const create = f1Case ? await command(docker, ['create', '--name', name, '--interactive', '--pull=never', '--network=none', '--read-only',
        '--cap-drop=ALL', '--cap-add=SETUID','--cap-add=SETGID','--cap-add=DAC_OVERRIDE','--cap-add=KILL','--user=0:0', '--security-opt=no-new-privileges', '--memory=512m',
        '--memory-swap=512m', '--pids-limit=128', '--cpus=1', '--tmpfs=/tmp:rw,noexec,nosuid,size=128m',
        '--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=0,gid=0,mode=0755', '--workdir=/workspace', '--env=HOME=/tmp',
        '--env=LANG=C.UTF-8', `--env=POTETO_QA_FIXTURE=${fixtures[index].toString('base64')}`,
        `--env=POTETO_QA_INPUT=${Buffer.from(input.stdin).toString('base64')}`,
          `--env=POTETO_F1_RUNTIME_BYTES=${support[0]}`,`--env=POTETO_F1_SANDBOX_BYTES=${support[1]}`,
          '--env=POTETO_F1_SUPPORT=/tmp/f1-protected','--env=POTETO_F1_RUNTIME=/tmp/f1-protected/runtime.mjs',
          '--env=POTETO_F1_INPUT=/tmp/poteto-qa-input',`--env=POTETO_F1_AUTHORITY=${JSON.stringify(input.f1_authority)}`,
        '--entrypoint=/bin/sh', manifest.image, '-ceu',
        [
          'umask 077', 'mkdir /tmp/f1-protected',
          'printf %s "$POTETO_F1_RUNTIME_BYTES" | base64 -d > /tmp/f1-protected/runtime.mjs',
          'printf %s "$POTETO_F1_SANDBOX_BYTES" | base64 -d > /tmp/f1-protected/sandbox.mjs',
          'unset POTETO_F1_RUNTIME_BYTES POTETO_F1_SANDBOX_BYTES',
          'printf %s "$POTETO_QA_FIXTURE" | base64 -d > /tmp/poteto-qa-case',
          'printf %s "$POTETO_QA_INPUT" | base64 -d > /tmp/poteto-qa-input',
          'umask 022', 'tar --no-same-owner -xf - -C /workspace',
          // Use the image's nested workspace dependencies. Never follow candidate symlinks as the launcher.
          'test ! -L packages && test ! -L packages/brain && test ! -L node_modules && test ! -e node_modules',
          'ln -sT /opt/qa/packages/brain/node_modules packages/brain/node_modules',
          'exec "$@"',
        ].join(' || exit 125; '),
        'poteto-qa', '/usr/local/bin/node', '/tmp/poteto-qa-case'])
        : await command(docker, ['create', '--name', name, '--interactive', '--pull=never', '--network=none', '--read-only',
        '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534', `--memory=${memory}`,
        `--memory-swap=${memory}`, '--pids-limit=128', '--cpus=1', '--tmpfs=/tmp:rw,noexec,nosuid,size=16m',
        '--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700', '--workdir=/workspace', '--env=HOME=/tmp',
        '--env=LANG=C.UTF-8', `--env=POTETO_QA_FIXTURE=${fixtures[index].toString('base64')}`,
        '--entrypoint=/bin/sh', image, '-ceu',
        'umask 077; printf %s "$POTETO_QA_FIXTURE" | base64 -d > /tmp/poteto-qa-case || exit 125; tar -xf - -C /workspace || exit 125; exec "$@"',
        'poteto-qa', ...testCase.argv.map(value => value === '/poteto-qa-case' ? '/tmp/poteto-qa-case' : value)]);
      if (create.code !== 0) fail('container_create_failed');
      try {
        const run = await streamArchive({ sourceBin: git,
          sourceArgs: ['-C', manifest.repository, 'archive', '--format=tar', input.revision],
          targetBin: docker, targetArgs: ['start', '--attach', '--interactive', name] });
        if (run.sourceCode !== 0) fail('revision_unavailable');
        const inspected = await command(docker, ['inspect', '--format={{json .State}}', name]);
        let state;
        try { state = JSON.parse(Buffer.from(inspected.stdout ?? '').toString('utf8')); } catch {}
        if (inspected.code !== 0 || state?.Status !== 'exited') fail('exit_unconfirmed');
        if ((runtime || testCase.recipe || layer) && state.OOMKilled === true) fail('runtime_oom');
        const exitCode = state.ExitCode;
        if (run.code !== exitCode || !Number.isSafeInteger(exitCode)
          || exitCode < 0 || exitCode > 255 || [125, 126, 127].includes(exitCode)) fail('exit_unconfirmed');
        if (testCase.recipe && Buffer.from(run.stdout ?? '').toString('utf8') !== protectedCaseDefinition(testCase.id, input.repo, testCase.criterion)?.outputs[exitCode]) {
          fail('recipe_observation_unconfirmed');
        }
        if(layer)parseF1DriverReport(run.stdout,layer,input,exitCode);
        const f1_layer=layer?f1LayerObservation(input.f1_authority,layer,input,exitCode,run.stdout??Buffer.alloc(0),run.stderr??Buffer.alloc(0)):null;
        const recipe = testCase.recipe && { ...testCase.recipe, exit_code: exitCode };
        const evidence = Buffer.from(JSON.stringify({ task_input_sha256: input.stdin_sha256, repo: input.repo,
          revision: input.revision, criterion: testCase.criterion, case_id: testCase.id ?? null,
          fixture_sha256: hash(fixtures[index]), exit_code: exitCode,
          stdout_sha256: hash(run.stdout ?? Buffer.alloc(0)), stderr_sha256: hash(run.stderr ?? Buffer.alloc(0)),
          ...(runtime && { runtime: { ...runtime, memory } }), ...(f1_layer && { f1_layer }), ...(recipe && { recipe }) }));
        observations.push({ criterion: testCase.criterion, case_id: testCase.id ?? null,
          case_pin: testCase.registration.case_pin, passed: exitCode === 0,
          observation: `exit=${exitCode}`, bytes: evidence, ...(f1_layer && { f1_layer }), ...(recipe && { recipe }) });
      } finally {
        const removed = await command(docker, ['rm', '--force', name]);
        if (removed.code !== 0) fail('cleanup_unconfirmed');
      }
    }
    return { repo: input.repo, task_id: input.task_id, revision: input.revision,
      candidate_revision: input.candidate_revision, qa_run_id: input.qa_run_id,
      stdin_sha256: input.stdin_sha256, observations };
  };
}
