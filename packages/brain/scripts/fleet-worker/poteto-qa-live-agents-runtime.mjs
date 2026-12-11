import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { createLiveAgentsDocker } from './poteto-qa-live-agents-container.mjs';
import { assertLiveAgentsRequest, executeLiveAgentsVerification } from './poteto-qa-live-agents-executor.mjs';

const postgresSocket = '/run/qa-postgres';
const providerSocket = '/run/qa-openai';
const imagePattern = /^sha256:[a-f0-9]{64}$/u;
const containerPattern = /^[a-f0-9]{64}$/u;
const trustedMount = /^\/[A-Za-z0-9._/-]+$/u;
const origins = { baseline: 'http://127.0.0.1:11001', candidate: 'http://127.0.0.1:11002' };
const owned = 'com.perfect21.qa.run';
const purpose = 'com.perfect21.qa.purpose';
const fail = reason => { throw Error('poteto_qa_live_agents_runtime_' + reason); };

function runDocker(docker, args, { stdin, signal, timeoutMs = 20_000, maxBuffer = 65_536 } = {}) {
  return new Promise(resolve => {
    const child = spawn(docker, args, { signal, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const append = (saved, chunk) => {
      if (saved.length + chunk.length <= maxBuffer) return Buffer.concat([saved, chunk]);
      child.kill('SIGKILL');
      return saved;
    };
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
    child.stdin.on('error', () => {});
    child.on('error', () => {});
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

async function waitForReady(probe) {
  const deadline = Date.now() + 8000;
  do {
    if (await probe()) return;
    await pause(350);
  } while (Date.now() < deadline);
  fail('not_ready');
}

function volumeMount(source, target) {
  return ['--mount', 'type=volume,source=' + source + ',target=' + target + ',volume-nocopy'];
}

async function startBroker({ docker, name, volume, releaseBrain, brokerImage, model, apiKey, runId, cleanup }) {
  const child = spawn(docker, ['run', '--rm', '--pull=never', '-i', '--name', name,
    '--label', owned + '=' + runId, '--label', purpose + '=broker', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--user=65534:65534', '--memory=192m', '--pids-limit=32',
    '-e', 'OPENAI_AGENTS_MODEL=' + model, ...volumeMount(volume, providerSocket),
    '--mount', 'type=bind,source=' + releaseBrain + ',target=/proof,readonly',
    '--entrypoint', 'node', brokerImage, '/proof/scripts/fleet-worker/poteto-qa-live-agents-broker.mjs'],
  { stdio: ['pipe', 'pipe', 'ignore'] });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  cleanup.push(() => {
    lines.close();
    child.stdin.end();
    return stopOwned(docker, name, runId, 'broker');
  });

  const exchange = async (message, status) => {
    child.stdin.write(JSON.stringify(message) + '\n');
    let timer;
    try {
      const result = await Promise.race([replies.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('poteto_qa_live_agents_runtime_broker_timeout')), 10_000);
      })]);
      if (result.done || result.value.length > 1024) fail('broker_control_invalid');
      const report = JSON.parse(result.value);
      if (report?.status !== status) fail('broker_control_invalid');
      return report;
    } finally {
      clearTimeout(timer);
    }
  };
  await exchange({ op: 'configure', key: apiKey }, 'ready');
  return async input => {
    await exchange({ op: 'begin', ...input }, 'ready_for_candidate');
    return {
      read: async () => (await exchange({ op: 'read' }, 'observed')).observation,
      close: async () => { await exchange({ op: 'close' }, 'closed'); },
    };
  };
}

async function stopOwned(docker, name, runId, role) {
  const inspect = target => runDocker(docker, ['container', 'inspect', '--format', '{{json .}}', target]);
  const missing = (result, target) => result.code === 1 && ['Error: No such object: ', 'Error: No such container: ',
    'Error response from daemon: No such container: '].some(prefix => result.stderr.toString().trim() === prefix + target);
  const result = await inspect(name);
  if (missing(result, name)) return;
  if (result.code !== 0) fail('cleanup_failed');
  const item = JSON.parse(result.stdout);
  if (item?.Name !== '/' + name || !containerPattern.test(item.Id ?? '')
    || item.Config?.Labels?.[owned] !== runId || item.Config.Labels[purpose] !== role) fail('cleanup_failed');
  const stopped = await runDocker(docker, ['stop', '--time=3', item.Id]);
  if (stopped.code !== 0 && !missing(await inspect(item.Id), item.Id)) fail('cleanup_failed');
  await waitForReady(async () => missing(await inspect(item.Id), item.Id));
}

export async function runLiveAgentsOnDocker(request, { docker, releaseBrain, imageFor, postgresImage,
  brokerImage, model, apiKey, signingKey } = {}) {
  assertLiveAgentsRequest(request);
  if (!trustedMount.test(docker ?? '') || !trustedMount.test(releaseBrain ?? '')
    || typeof imageFor !== 'function' || !imagePattern.test(postgresImage ?? '') || !imagePattern.test(brokerImage ?? '')
    || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u.test(model ?? '')
    || !/^sk-[A-Za-z0-9_-]{20,512}$/u.test(apiKey ?? '')) fail('configuration_invalid');
  const { base, head } = request.context;
  const images = { baseline: imageFor(base), candidate: imageFor(head) };
  if (!Object.values(images).every(image => imagePattern.test(image ?? ''))) fail('image_unregistered');

  const runId = randomUUID();
  const name = resource => 'cecelia-agents-qa-' + runId + '-' + resource;
  const command = (args, options) => runDocker(docker, args, options);
  const run = async (args, options) => {
    const result = await command(args, options);
    if (result.code !== 0) fail('docker_failed');
    return result.stdout.toString().trim();
  };
  const cleanup = [];
  for (const [role, revision] of [['baseline', base], ['candidate', head]]) {
    const inspected = JSON.parse(await run(['image', 'inspect', '--format={{json .}}', images[role]]));
    if (inspected?.Id !== images[role] || (inspected.Config?.Env ?? [])
      .filter(entry => entry.startsWith('GIT_SHA=')).join('\n') !== 'GIT_SHA=' + revision
      || Object.keys(inspected.Config.Volumes ?? {}).length) fail('image_unregistered');
  }
  const createVolume = async role => {
    const volume = name(role);
    if (await run(['volume', 'create', '--label', owned + '=' + runId, '--label', purpose + '=' + role, volume]) !== volume) {
      fail('volume_failed');
    }
    cleanup.push(() => run(['volume', 'rm', volume]));
    return volume;
  };
  const startDatabase = async role => {
    const database = 'cecelia_agents_qa_' + role + '_test';
    const roleName = role + '-postgres';
    const volume = await createVolume(roleName);
    const container = name(role + '-database');
    const mount = volumeMount(volume, postgresSocket);
    await run(['run', '--rm', '--pull=never', '--network=none', ...mount, '--entrypoint', 'sh', postgresImage,
      '-c', 'chown postgres:postgres /run/qa-postgres && chmod 1777 /run/qa-postgres']);
    cleanup.push(() => stopOwned(docker, container, runId, roleName));
    await run(['run', '--rm', '--pull=never', '-d', '--network=none', '--name', container,
      '--label', owned + '=' + runId, '--label', purpose + '=' + roleName,
      '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,nodev,size=1g', '--memory=768m', '--pids-limit=64',
      '-e', 'POSTGRES_USER=cecelia_qa', '-e', 'POSTGRES_DB=' + database, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      ...mount, postgresImage, 'postgres', '-c', 'unix_socket_directories=/var/run/postgresql,' + postgresSocket,
      '-c', 'listen_addresses=']);
    await waitForReady(async () => (await command(['exec', container, 'pg_isready',
      '-h', postgresSocket, '-U', 'cecelia_qa', '-d', database])).code === 0);
    await run(['run', '--rm', '--pull=never', '--network=none', '--memory=768m', '--pids-limit=128',
      '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only', ...mount,
      '-e', 'NODE_ENV=test', '-e', 'DB_USER=cecelia_qa', '-e', 'DB_HOST=' + postgresSocket, '-e', 'DB_NAME=' + database,
      '--entrypoint', 'node', images[role], 'src/migrate.js'], { timeoutMs: 60_000, maxBuffer: 1_048_576 });
    if (await run(['exec', container, 'psql', '-h', postgresSocket, '-U', 'cecelia_qa', '-d', database,
      '-Atc', "select to_regclass('public.tasks')"]) !== 'tasks') fail('database_unready');
  };

  try {
    const sharedSource = await mkdtemp(path.join(await realpath(tmpdir()), 'poteto-live-agents-'));
    cleanup.push(() => rm(sharedSource, { recursive: true }));
    await chmod(sharedSource, 0o755);
    for (const relative of ['src', 'src/lib', 'scripts', 'scripts/fleet-worker']) {
      const directory = path.join(sharedSource, relative);
      await mkdir(directory);
      await chmod(directory, 0o755);
    }
    const modules = ['package.json', 'src/lib/openai-agents-client.js',
      ...['broker', 'preload', 'upstream', 'wire'].map(name => 'scripts/fleet-worker/poteto-qa-live-agents-' + name + '.mjs')];
    for (const relative of modules) {
      const target = path.join(sharedSource, relative);
      await copyFile(path.join(releaseBrain, relative), target);
      await chmod(target, 0o644);
    }
    await startDatabase('baseline');
    await startDatabase('candidate');
    const volume = await createVolume('egress');
    await run(['run', '--rm', '--pull=never', '--network=none', ...volumeMount(volume, providerSocket),
      '--entrypoint', 'chown', brokerImage, '65534:65534', providerSocket]);
    const beginProtectedUpstream = await startBroker({ docker, name: name('broker'), volume,
      releaseBrain: sharedSource, brokerImage, model, apiKey, runId, cleanup });
    const runtime = createLiveAgentsDocker({ command, runId, preloaderDirectory: sharedSource + '/scripts/fleet-worker' });
    const services = new Map();
    return await executeLiveAgentsVerification(request, { model, signingKey, beginProtectedUpstream,
      startRevision: async ({ role, revision, token, model: revisionModel }) => {
        const service = await runtime.startRevision({ role, revision, token, model: revisionModel, image: images[role] });
        try {
          await waitForReady(async () => {
            try { return (await service.request('/api/brain/health')).ok; }
            catch { return false; }
          });
        } catch (error) {
          await service.stop();
          throw error;
        }
        const origin = origins[role];
        services.set(origin, service);
        return { ...service, origin };
      },
      fetchImpl: (url, options) => {
        if (!services.has(url.origin)) fail('destination_invalid');
        return services.get(url.origin).request(url.pathname, options);
      },
    });
  } finally {
    let failed = false;
    for (const release of cleanup.reverse()) {
      try { await release(); }
      catch { failed = true; }
    }
    if (failed) fail('cleanup_failed');
  }
}
