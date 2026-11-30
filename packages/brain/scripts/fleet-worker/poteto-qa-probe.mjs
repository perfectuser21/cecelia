#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REQUEST_FIELDS = 'criteria,qa_actor,qa_run_id,repo,revision,stdin,stdin_sha256';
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
  if (!input || Object.keys(input).sort().join(',') !== REQUEST_FIELDS || input.repo !== manifest.repo
    || !SHA.test(input.revision ?? '') || !UUID.test(input.qa_run_id ?? '')
    || typeof input.qa_actor !== 'string' || !input.qa_actor.trim() || input.qa_actor !== input.qa_actor.trim()
    || typeof input.stdin !== 'string' || Buffer.byteLength(input.stdin) > 1024 * 1024
    || !DIGEST.test(input.stdin_sha256 ?? '') || hash(input.stdin) !== input.stdin_sha256) fail('request_invalid');
  if (!Array.isArray(input.criteria) || input.criteria.length === 0
    || new Set(input.criteria).size !== input.criteria.length) fail('criteria_untrusted');
  const cases = new Map(manifest.cases.map(item => [item.criterion, item]));
  if (!input.criteria.every(criterion => cases.has(criterion))) fail('criteria_untrusted');
  return input.criteria.map(criterion => cases.get(criterion));
}

export function createPotetoQaProbe({ manifest, command = systemCommand, readFile = fs.readFileSync,
  git = '/usr/bin/git', docker = '/opt/homebrew/bin/docker' }) {
  validateManifest(manifest);
  return async input => {
    const cases = validateRequest(input, manifest);
    const fixtures = cases.map(item => {
      const bytes = readFile(item.fixture);
      if (!Buffer.isBuffer(bytes) || hash(bytes) !== item.fixture_sha256) fail('fixture_changed');
      return bytes;
    });
    const archive = await command(git,
      ['-C', manifest.repository, 'archive', '--format=tar', input.revision], { timeout: 30000 });
    if (archive.code !== 0 || !Buffer.isBuffer(archive.stdout) || archive.stdout.length === 0) fail('revision_unavailable');

    const observations = [];
    for (let index = 0; index < cases.length; index += 1) {
      const testCase = cases[index];
      const name = `poteto-qa-${input.qa_run_id}-${input.revision.slice(0, 12)}-${index}`;
      const create = await command(docker, ['create', '--name', name, '--pull=never', '--network=none', '--read-only',
        '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534', '--memory=512m',
        '--memory-swap=512m', '--pids-limit=128', '--cpus=1', '--tmpfs=/tmp:rw,noexec,nosuid,size=16m',
        '--workdir=/workspace', '--env=HOME=/tmp', '--env=LANG=C.UTF-8', '--entrypoint', testCase.argv[0],
        manifest.image, ...testCase.argv.slice(1)]);
      if (create.code !== 0) fail('container_create_failed');
      try {
        const source = await command(docker, ['cp', '-', `${name}:/workspace`], { input: archive.stdout });
        if (source.code !== 0) fail('source_copy_failed');
        const fixture = await command(docker, ['cp', testCase.fixture, `${name}:/poteto-qa-case`]);
        if (fixture.code !== 0) fail('fixture_copy_failed');
        const run = await command(docker, ['start', '--attach', name], { timeout: 60000 });
        const inspected = await command(docker, ['inspect', '--format={{.State.ExitCode}}', name]);
        const exitCode = Number.parseInt(Buffer.from(inspected.stdout ?? '').toString('utf8').trim(), 10);
        if (inspected.code !== 0 || run.code !== exitCode || !Number.isSafeInteger(exitCode)
          || exitCode < 0 || exitCode > 255) fail('exit_unconfirmed');
        const evidence = Buffer.from(JSON.stringify({ task_input_sha256: input.stdin_sha256, repo: input.repo,
          revision: input.revision, criterion: testCase.criterion, fixture_sha256: hash(fixtures[index]), exit_code: exitCode,
          stdout_sha256: hash(run.stdout ?? Buffer.alloc(0)), stderr_sha256: hash(run.stderr ?? Buffer.alloc(0)) }));
        observations.push({ criterion: testCase.criterion, passed: exitCode === 0,
          observation: `exit=${exitCode}`, bytes: evidence });
      } finally {
        await command(docker, ['rm', '--force', name]);
      }
    }
    return { repo: input.repo, revision: input.revision, qa_run_id: input.qa_run_id,
      actor: input.qa_actor, stdin_sha256: input.stdin_sha256, observations };
  };
}
