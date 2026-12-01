#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {validF1Authority,f1LayerObservation,parseF1DriverReport} from '../../src/f1-authority-evidence/evidence.js';
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REQUEST_FIELDS = 'criteria,qa_run_id,repo,revision,stdin,stdin_sha256';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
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

function validateManifest(manifest) {
  const validCase = item => item && typeof item.criterion === 'string' && item.criterion.trim()
    && Array.isArray(item.argv) && item.argv.length > 0
    && item.argv.every(value => typeof value === 'string' && value.length > 0 && !value.includes('\0'))
    && typeof item.fixture === 'string' && item.fixture.startsWith('/') && DIGEST.test(item.fixture_sha256 ?? '');
  if (manifest?.schema_version !== 'poteto-qa-cases/v1'
    || manifest.repo !== 'perfectuser21/cecelia'
    || typeof manifest.repository !== 'string' || !manifest.repository.startsWith('/')
    || !/^sha256:[a-f0-9]{64}$/.test(manifest.image ?? '')
    || !Array.isArray(manifest.cases) || manifest.cases.length === 0 || !manifest.cases.every(validCase)
    || new Set(manifest.cases.map(item => item.criterion)).size !== manifest.cases.length) fail('manifest_invalid');
  if(manifest.f1_authority!==undefined){
    if(!validF1Authority(manifest.f1_authority)||!manifest.f1_authority.support_files||!manifest.f1_authority.layers.every(layer=>{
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

async function main() {
  const input = fs.readFileSync(0, { encoding: 'utf8', flag: 'r' });
  if (Buffer.byteLength(input) > 1024 * 1024) fail('request_invalid');
  const manifest = protectedManifest(process.env.CECELIA_POTETO_QA_CASES ?? '/usr/local/etc/cecelia/poteto-qa-cases.json');
  manifest.cases?.forEach(item => requireRootProtected(item.fixture));
  const report = await createPotetoQaProbe({ manifest })(JSON.parse(input));
  process.stdout.write(JSON.stringify({ ...report,
    observations: report.observations.map(item => ({ ...item, bytes: item.bytes.toString('base64') })) }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => { process.stderr.write('poteto_qa_probe_unconfirmed\n'); process.exitCode = 1; });
}

function validateRequest(input, manifest) {
  const hasF1=input&&Object.hasOwn(input,'f1_authority');
  const fields=hasF1?'criteria,f1_authority,qa_run_id,repo,revision,stdin,stdin_sha256':REQUEST_FIELDS;
  if (!input || Object.keys(input).sort().join(',') !== fields || input.repo !== manifest.repo
    || !SHA.test(input.revision ?? '') || !UUID.test(input.qa_run_id ?? '')
    || typeof input.stdin !== 'string' || Buffer.byteLength(input.stdin) > 1024 * 1024
    || !DIGEST.test(input.stdin_sha256 ?? '') || hash(input.stdin) !== input.stdin_sha256) fail('request_invalid');
  if (!Array.isArray(input.criteria) || input.criteria.length === 0
    || new Set(input.criteria).size !== input.criteria.length) fail('criteria_untrusted');
  const cases = new Map(manifest.cases.map(item => [item.criterion, item]));
  if (!input.criteria.every(criterion => cases.has(criterion))) fail('criteria_untrusted');
  if(hasF1&&(!validF1Authority(input.f1_authority)||!isDeepStrictEqual(input.f1_authority,manifest.f1_authority)
    ||!input.f1_authority.layers.every(layer=>input.criteria.includes(layer.criterion))))fail('f1_authority_untrusted');
  return input.criteria.map(criterion => cases.get(criterion));
}

export function createPotetoQaProbe({ manifest, command = systemCommand, streamArchive = systemStreamArchive,
  readFile = fs.readFileSync,
  git = '/usr/bin/git', docker = '/opt/homebrew/bin/docker' }) {
  validateManifest(manifest);
  return async input => {
    const cases = validateRequest(input, manifest);
    const fixtures = cases.map(item => {
      const bytes = readFile(item.fixture);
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
      const f1Case=input.f1_authority?.layers.some(layer=>layer.criterion===testCase.criterion)===true;
      const name = `poteto-qa-${input.qa_run_id}-${input.revision.slice(0, 12)}-${index}`;
      const create = await command(docker, ['create', '--name', name, '--interactive', '--pull=never', '--network=none', '--read-only',
        '--cap-drop=ALL', ...(f1Case?['--cap-add=SETUID','--cap-add=SETGID','--cap-add=DAC_OVERRIDE','--cap-add=KILL','--user=0:0']:['--user=65534:65534']), '--security-opt=no-new-privileges', '--memory=512m',
        '--memory-swap=512m', '--pids-limit=128', '--cpus=1', f1Case?'--tmpfs=/tmp:rw,noexec,nosuid,size=128m':'--tmpfs=/tmp:rw,noexec,nosuid,size=16m',
        f1Case?'--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=0,gid=0,mode=0755':'--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700', '--workdir=/workspace', '--env=HOME=/tmp',
        '--env=LANG=C.UTF-8', `--env=POTETO_QA_FIXTURE=${fixtures[index].toString('base64')}`,
        ...(f1Case?[`--env=POTETO_QA_INPUT=${Buffer.from(input.stdin).toString('base64')}`,
          `--env=POTETO_F1_RUNTIME_BYTES=${support[0]}`,`--env=POTETO_F1_SANDBOX_BYTES=${support[1]}`,
          '--env=POTETO_F1_SUPPORT=/tmp/f1-protected','--env=POTETO_F1_RUNTIME=/tmp/f1-protected/runtime.mjs',
          '--env=POTETO_F1_INPUT=/tmp/poteto-qa-input',`--env=POTETO_F1_AUTHORITY=${JSON.stringify(input.f1_authority)}`]:[]),
        '--entrypoint=/bin/sh', manifest.image, '-ceu',
        f1Case?'umask 077; mkdir /tmp/f1-protected || exit 125; printf %s "$POTETO_F1_RUNTIME_BYTES" | base64 -d > /tmp/f1-protected/runtime.mjs || exit 125; printf %s "$POTETO_F1_SANDBOX_BYTES" | base64 -d > /tmp/f1-protected/sandbox.mjs || exit 125; unset POTETO_F1_RUNTIME_BYTES POTETO_F1_SANDBOX_BYTES; printf %s "$POTETO_QA_FIXTURE" | base64 -d > /tmp/poteto-qa-case || exit 125; printf %s "$POTETO_QA_INPUT" | base64 -d > /tmp/poteto-qa-input || exit 125; umask 022; tar --no-same-owner -xf - -C /workspace || exit 125; exec "$@"'
          :'umask 077; printf %s "$POTETO_QA_FIXTURE" | base64 -d > /tmp/poteto-qa-case || exit 125; tar -xf - -C /workspace || exit 125; exec "$@"',
        'poteto-qa', ...(f1Case?['/usr/local/bin/node','/tmp/poteto-qa-case']:testCase.argv.map(value => value === '/poteto-qa-case' ? '/tmp/poteto-qa-case' : value === '/poteto-qa-input'?'/tmp/poteto-qa-input':value))]);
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
        const exitCode = state?.ExitCode;
        if (run.code !== exitCode || !Number.isSafeInteger(exitCode)
          || exitCode < 0 || exitCode > 255 || [125, 126, 127].includes(exitCode)) fail('exit_unconfirmed');
        const layer=input.f1_authority?.layers.find(layer=>layer.criterion===testCase.criterion);
        if(layer)parseF1DriverReport(run.stdout,layer,input,exitCode);
        const f1_layer=layer?f1LayerObservation(input.f1_authority,layer,input,exitCode,run.stdout??Buffer.alloc(0),run.stderr??Buffer.alloc(0)):null;
        const evidence = Buffer.from(JSON.stringify({ task_input_sha256: input.stdin_sha256, repo: input.repo,
          revision: input.revision, criterion: testCase.criterion, fixture_sha256: hash(fixtures[index]), exit_code: exitCode,
          stdout_sha256: hash(run.stdout ?? Buffer.alloc(0)), stderr_sha256: hash(run.stderr ?? Buffer.alloc(0)),...(f1_layer?{f1_layer}:{}) }));
        observations.push({ criterion: testCase.criterion, passed: exitCode === 0,
          observation: `exit=${exitCode}`, bytes: evidence,...(f1_layer?{f1_layer}:{}) });
      } finally {
        const removed = await command(docker, ['rm', '--force', name]);
        if (removed.code !== 0) fail('cleanup_unconfirmed');
      }
    }
    return { repo: input.repo, revision: input.revision, qa_run_id: input.qa_run_id,
      stdin_sha256: input.stdin_sha256, observations };
  };
}
