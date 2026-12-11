import path from 'node:path';
import { randomUUID } from 'node:crypto';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha = /^[a-f0-9]{40}$/u;
const containerId = /^[a-f0-9]{64}$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const authToken = /^[a-f0-9]{64}$/u;
const fixedModel = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u;
const mountPath = /^\/[A-Za-z0-9._/-]+$/u;
const owner = 'com.perfect21.qa.run';
const instance = 'com.perfect21.qa.instance';
const purpose = 'com.perfect21.qa.purpose';
const revisionLabel = 'com.perfect21.qa.revision';
const pgDirectory = '/run/qa-postgres';
const egressDirectory = '/run/qa-openai';
const preloadDirectory = '/run/qa-preload';
const healthPath = '/api/brain/health';
const agentsPath = '/api/brain/llm-service/agents/run';
const maxBody = 32_768;
const maxReport = 65_536;

const localRequest = String.raw`
async function main() {
  const input = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 8192) throw Error('request');
    input.push(chunk);
  }
  const { path, method, body, token } = JSON.parse(Buffer.concat(input).toString('utf8'));
  const isHealth = path === '/api/brain/health' && method === 'GET' && token === undefined && body === undefined;
  const isAgents = path === '/api/brain/llm-service/agents/run' && method === 'POST'
    && typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)
    && typeof body === 'string' && Buffer.byteLength(body) <= 4096;
  if (!isHealth && !isAgents) throw Error('request');
  const response = await fetch('http://127.0.0.1:5221' + path, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(isHealth ? 10000 : 130000),
    headers: isAgents ? { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } : {},
  });
  const output = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 32768) throw Error('response');
    output.push(Buffer.from(chunk));
  }
  process.stdout.write(JSON.stringify({ status: response.status, body: Buffer.concat(output).toString('base64') }));
}
main().catch(() => { process.exitCode = 1; });`;

function fail(reason) {
  throw Error('poteto_qa_live_agents_container_' + reason);
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

function output(value, limit) {
  if (typeof value !== 'string' && !Buffer.isBuffer(value)) return null;
  return Buffer.byteLength(value) <= limit ? value.toString('utf8').trim() : null;
}

function parsed(value) {
  const encoded = output(value, maxReport);
  if (encoded === null) fail('output_invalid');
  try { return JSON.parse(encoded); } catch { fail('output_invalid'); }
}

function volumeName(runId, role) {
  return 'cecelia-agents-qa-' + runId + '-' + role;
}

function bind(source, target, type) {
  return ['--mount', 'type=' + type + ',source=' + source + ',target=' + target + ',readonly'
    + (type === 'volume' ? ',volume-nocopy' : '')];
}

function publicResponse(result) {
  if (result.code !== 0) fail('request_failed');
  const report = parsed(result.stdout);
  if (!report || Object.keys(report).sort().join(',') !== 'body,status'
    || !Number.isInteger(report.status) || report.status < 200 || report.status > 599
    || typeof report.body !== 'string') fail('response_invalid');
  const bytes = Buffer.from(report.body, 'base64');
  if (bytes.length > maxBody || bytes.toString('base64') !== report.body) fail('response_invalid');
  if ([204, 205, 304].includes(report.status) && bytes.length !== 0) fail('response_invalid');
  return new Response(bytes.length ? bytes : null, { status: report.status });
}

// The provisioner creates only the labeled ephemeral socket volumes. The Docker transport is
// trusted, accepts an argument array, and must honor time, cancellation and stdout/stderr bounds.
export function createLiveAgentsDocker({ command, runId, preloaderDirectory } = {}) {
  if (typeof command !== 'function' || !matches(uuid, runId) || !matches(mountPath, preloaderDirectory)
    || path.posix.normalize(preloaderDirectory) !== preloaderDirectory) fail('configuration_invalid');
  const egressVolume = volumeName(runId, 'egress');

  const invoke = async (args, { stdin, signal, timeoutMs = 10_000 } = {}) => {
    let result;
    try { result = await command(args, { stdin, signal, timeoutMs, maxBuffer: maxReport }); }
    catch { fail('command_failed'); }
    if (!Number.isInteger(result?.code)) fail('command_failed');
    return result;
  };

  const inspectContainer = async target => {
    const result = await invoke(['container', 'inspect', '--format={{json .}}', target]);
    if (result.code === 0) {
      const container = parsed(result.stdout);
      if (!matches(containerId, container?.Id)) fail('inspect_failed');
      return container;
    }
    const error = output(result.stderr, 512);
    if (result.code === 1 && ['Error: No such object: ', 'Error: No such container: ',
      'Error response from daemon: No such container: '].some(prefix => error === prefix + target)) return null;
    fail('inspect_failed');
  };

  const verifyVolume = async (volume, role) => {
    const result = await invoke(['volume', 'inspect', '--format={{json .}}', volume]);
    if (result.code !== 0) fail('volume_unverified');
    const item = parsed(result.stdout);
    if (item?.Name !== volume || item.Driver !== 'local' || item.Scope !== 'local'
      || Object.keys(item.Options ?? {}).length !== 0
      || item.Labels?.[owner] !== runId || item.Labels?.[purpose] !== role) fail('volume_unverified');
  };

  async function startRevision({ role, revision, image, token, model } = {}) {
    const candidate = role === 'candidate';
    if ((!candidate && role !== 'baseline') || !matches(sha, revision) || !matches(imageId, image)
      || !matches(authToken, token) || (candidate ? !matches(fixedModel, model) : model !== undefined)) fail('request_invalid');
    const name = volumeName(runId, role);
    const postgresPurpose = role + '-postgres';
    const postgresVolume = volumeName(runId, postgresPurpose);
    const metadata = await invoke(['image', 'inspect', '--format={{json .}}', image]);
    if (metadata.code !== 0) fail('image_unverified');
    const inspectedImage = parsed(metadata.stdout);
    const env = inspectedImage?.Config?.Env;
    if (inspectedImage?.Id !== image || !Array.isArray(env)
      || env.filter(value => typeof value === 'string' && value.startsWith('GIT_SHA=')).join('\n') !== 'GIT_SHA=' + revision
      || Object.keys(inspectedImage.Config.Volumes ?? {}).length !== 0) fail('image_unverified');
    await verifyVolume(postgresVolume, postgresPurpose);
    if (candidate) await verifyVolume(egressVolume, 'egress');
    if (await inspectContainer(name)) fail('container_exists');

    const instanceId = randomUUID();
    const owns = item => matches(containerId, item?.Id) && item.Image === image && item.Name === '/' + name
      && item.Config?.Labels?.[owner] === runId && item.Config.Labels[purpose] === role
      && item.Config.Labels[revisionLabel] === revision && item.Config.Labels[instance] === instanceId;
    const remove = async target => {
      const item = await inspectContainer(target);
      if (!item) return;
      if (!owns(item) || (matches(containerId, target) && target !== item.Id)) fail('cleanup_unconfirmed');
      const result = await invoke(['rm', '--force', item.Id]);
      if (result.code !== 0 || output(result.stdout, 256) !== item.Id || await inspectContainer(item.Id)) {
        fail('cleanup_unconfirmed');
      }
    };

    const mounts = [{ type: 'volume', source: postgresVolume, target: pgDirectory }];
    if (candidate) {
      mounts.push({ type: 'volume', source: egressVolume, target: egressDirectory },
        { type: 'bind', source: preloaderDirectory, target: preloadDirectory });
    }
    const startup = ['-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp',
      'NODE_ENV=test', 'SKIP_MIGRATIONS=true', 'CECELIA_LLM_DISABLED=true', 'BRAIN_PORT=5221',
      'GIT_SHA=' + revision, 'DB_HOST=' + pgDirectory, 'DB_PORT=5432', 'DB_USER=cecelia_qa',
      'DB_NAME=cecelia_agents_qa_' + role + '_test', 'CECELIA_INTERNAL_TOKEN=' + token];
    if (candidate) startup.push('OPENAI_AGENTS_API_KEY=isolated-agents-qa', 'OPENAI_AGENTS_MODEL=' + model);
    startup.push('/usr/local/bin/node');
    if (candidate) startup.push('--import=' + preloadDirectory + '/poteto-qa-live-agents-preload.mjs');
    startup.push('/app/server.js');

    let id;
    try {
      const result = await invoke(['create', '--name', name, '--label', owner + '=' + runId, '--label', instance + '=' + instanceId,
        '--label', purpose + '=' + role, '--label', revisionLabel + '=' + revision,
        '--pull=never', '--network=none', '--read-only', '--no-healthcheck', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--user=65534:65534', '--pids-limit=128', '--cpu-period=100000',
        '--cpu-quota=100000', '--memory=768m', '--memory-swap=768m', '--restart=no',
        '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777', '--workdir=/app', '--entrypoint=/usr/bin/env',
        ...mounts.flatMap(item => bind(item.source, item.target, item.type)), image, ...startup], { timeoutMs: 30_000 });
      if (result.code !== 0) fail('create_failed');
      const createdId = output(result.stdout, 256);
      if (!matches(containerId, createdId)) fail('create_failed');
      const created = await inspectContainer(createdId);
      if (!owns(created) || created.Id !== createdId) fail('container_unverified');
      id = createdId;
      const config = created.HostConfig;
      const actualMounts = created.Mounts;
      if (config?.NetworkMode !== 'none' || config.ReadonlyRootfs !== true || config.Privileged !== false
        || created.Config.User !== '65534:65534' || config.PidsLimit !== 128 || config.Memory !== 805306368
        || config.MemorySwap !== config.Memory || config.CpuPeriod !== 100000 || config.CpuQuota !== 100000
        || config.AutoRemove !== false || config.RestartPolicy?.Name !== 'no' || config.PublishAllPorts !== false
        || config.PidMode === 'host' || config.IpcMode === 'host' || (config.Binds ?? []).length !== 0
        || Object.keys(config.PortBindings ?? {}).length !== 0 || (config.Devices ?? []).length !== 0
        || config.CapDrop?.length !== 1 || config.CapDrop[0] !== 'ALL' || (config.CapAdd ?? []).length !== 0
        || !Array.isArray(config.SecurityOpt) || !config.SecurityOpt.some(value => /^no-new-privileges(?:=true)?$/.test(value))
        || !Array.isArray(actualMounts) || actualMounts.length !== mounts.length
        || !mounts.every(mount => actualMounts.some(actual => actual.Type === mount.type
          && actual.Destination === mount.target && actual.RW === false
          && (actual.Type === 'volume' ? actual.Name : actual.Source) === mount.source))) fail('container_unverified');
      const started = await invoke(['start', id]);
      if (started.code !== 0 || output(started.stdout, 256) !== id) fail('start_failed');
    } catch (error) {
      await remove(id ?? name);
      throw error;
    }

    let closed = false;
    let cleanup;
    const stop = () => {
      closed = true;
      cleanup ??= remove(id).catch(error => { cleanup = undefined; throw error; });
      return cleanup;
    };

    const request = async (requestPath, { method = 'GET', headers, body, signal } = {}) => {
      if (closed) fail('container_closed');
      const isHealth = requestPath === healthPath && method === 'GET' && body === undefined && headers === undefined;
      const isAgents = requestPath === agentsPath && method === 'POST' && typeof body === 'string'
        && Buffer.byteLength(body) <= 4096 && new Headers(headers).get('authorization') === 'Bearer ' + token;
      if (!isHealth && !isAgents) fail('request_invalid');
      const stdin = JSON.stringify({ path: requestPath, method, body, ...(isAgents && { token }) });
      const response = await invoke(['exec', '--interactive', id, '/usr/bin/env', '-i',
        '/usr/local/bin/node', '--input-type=commonjs', '-e', localRequest], { stdin, signal,
        timeoutMs: isHealth ? 10_000 : 130_000 });
      return publicResponse(response);
    };

    return Object.freeze({ revision, id, request, stop });
  }

  return Object.freeze({ startRevision });
}
