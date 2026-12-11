import { expect, it, vi } from 'vitest';
import { createLiveAgentsDocker } from './poteto-qa-live-agents-container.mjs';

const runId = '7ac39f00-f8b6-4c57-a704-cc03ec378d3e';
const revision = 'a'.repeat(40);
const image = 'sha256:' + 'b'.repeat(64);
const token = 'c'.repeat(64);
const dockerId = 'd'.repeat(64);
const prefix = 'cecelia-agents-qa-' + runId + '-';
const postgresVolume = prefix + 'candidate-postgres';
const egressVolume = prefix + 'egress';
const preloaderDirectory = '/protected/qa/release';
const owner = 'com.perfect21.qa.run';
const purpose = 'com.perfect21.qa.purpose';
const instance = 'com.perfect21.qa.instance';
const candidate = { role: 'candidate', revision, image, token, model: 'gpt-test' };
const healthPath = '/api/brain/health';
const agentsPath = '/api/brain/llm-service/agents/run';
const response = (status, body) => JSON.stringify({ status, body: Buffer.from(body).toString('base64') });
const result = (stdout = '', code = 0, stderr = '') => ({ code, stdout, stderr });
const json = value => result(JSON.stringify(value));
const options = (args, flag) => args.flatMap((value, i) => value === flag ? [args[i + 1]] : []);

function fixture({ wrongImage = false, wrongRevision = false, imageVolumes = false, volumeOpt = false,
  wrongVolumeOwner = false, config = {}, mountDrift = false, startFails = false, noCreateReceipt = false,
  nameCollision = false, wrongCreateId = false, missingPrefix = 'Error: No such object: ',
  responseData = response(200, '{"status":"healthy"}'),
} = {}) {
  let created;
  const metadata = { Id: wrongImage ? 'sha256:' + 'c'.repeat(64) : image,
    Config: { Env: ['GIT_SHA=' + (wrongRevision ? 'e'.repeat(40) : revision), 'HOSTILE_IMAGE_ENV=value'],
      ...(imageVolumes && { Volumes: { '/outside': {} } }) } };
  const command = vi.fn(async args => {
    if (args[0] === 'image') return json(metadata);
    if (args[0] === 'volume') {
      const Name = args.at(-1);
      return json({ Name, Driver: 'local', Scope: 'local', Options: volumeOpt ? { device: '/host/data' } : null,
        Labels: { [owner]: wrongVolumeOwner ? 'another-run' : runId, [purpose]: Name.slice(prefix.length) } });
    }
    if (args[0] === 'container') {
      const target = args.at(-1);
      if (created && [created.Name.slice(1), created.Id].includes(target)) return json(created);
      return result('', 1, missingPrefix + target);
    }
    if (args[0] === 'create') {
      const [name] = options(args, '--name');
      const labels = Object.fromEntries(options(args, '--label').map(label => label.split('=')));
      if (nameCollision) labels[instance] = '22222222-2222-2222-2222-222222222222';
      const Mounts = options(args, '--mount').map(wire => {
        const data = Object.fromEntries(wire.split(',').map(entry => entry.split('=')));
        return { Type: data.type, Source: data.source, Name: data.source, Destination: data.target,
          RW: !wire.split(',').includes('readonly') };
      });
      if (mountDrift) Mounts.push({ Type: 'bind', Source: '/host/data', Destination: '/data', RW: false });
      created = {
        Id: dockerId, Image: image, Name: '/' + name, Config: { Labels: labels, User: '65534:65534' }, Mounts,
        HostConfig: { NetworkMode: 'none', ReadonlyRootfs: true, Privileged: false, PidsLimit: 128,
          Memory: 805306368, MemorySwap: 805306368, CpuPeriod: 100000, CpuQuota: 100000, AutoRemove: false,
          RestartPolicy: { Name: 'no' }, PublishAllPorts: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
          ...config },
      };
      if (nameCollision) return result('', 1, 'name is already in use');
      if (noCreateReceipt) throw Error('ambiguous create');
      return result(wrongCreateId ? 'f'.repeat(64) : dockerId);
    }
    if (args[0] === 'start') return startFails ? result('', 1, 'private docker detail') : result(dockerId);
    if (args[0] === 'rm') {
      expect(args).toEqual(['rm', '--force', dockerId]);
      created = null;
      return result(dockerId);
    }
    if (args[0] === 'exec') return result(responseData);
    throw Error('unexpected fake command');
  });
  const settings = { command, runId, preloaderDirectory };
  return { adapter: createLiveAgentsDocker(settings), command, settings };
}

it('固定镜像、只读隔离卷和资源上限，启动进程无需宿主环境', async () => {
  const { adapter, command } = fixture();
  const service = await adapter.startRevision(candidate);
  const [[args]] = command.mock.calls.filter(([args]) => args[0] === 'create');
  expect(args).toEqual(expect.arrayContaining([
    '--pull=never', '--network=none', '--read-only', '--no-healthcheck', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--user=65534:65534', '--pids-limit=128', '--memory=768m', '--memory-swap=768m',
    '--restart=no', 'GIT_SHA=' + revision, 'DB_HOST=/run/qa-postgres', 'DB_NAME=cecelia_agents_qa_candidate_test',
    'NODE_ENV=test', 'OPENAI_AGENTS_API_KEY=isolated-agents-qa',
    '--import=/run/qa-preload/poteto-qa-live-agents-preload.mjs', '/app/server.js',
  ]));
  expect(options(args, '--mount')).toEqual([
    'type=volume,source=' + postgresVolume + ',target=/run/qa-postgres,readonly,volume-nocopy',
    'type=volume,source=' + egressVolume + ',target=/run/qa-openai,readonly,volume-nocopy',
    'type=bind,source=' + preloaderDirectory + ',target=/run/qa-preload,readonly',
  ]);
  expect(args.slice(args.indexOf(image), args.indexOf(image) + 2)).toEqual([image, '-i']);
  expect(args).not.toContain('--privileged');
  expect(args).not.toContain('--publish');
  expect(args).not.toContain('HOSTILE_IMAGE_ENV=value');
  expect(service).toMatchObject({ id: dockerId, revision });
  await Promise.all([service.stop(), service.stop()]);
  expect(command.mock.calls.filter(([argv]) => argv[0] === 'rm')).toHaveLength(1);
});

it.each(['Error: No such object: ', 'Error response from daemon: No such container: '])(
  '基线不挂载上游通道或预加载程序（%s）', async missingPrefix => {
  const { adapter, command } = fixture({ missingPrefix });
  const service = await adapter.startRevision({ role: 'baseline', revision, image, token });
  const [[args]] = command.mock.calls.filter(([args]) => args[0] === 'create');
  expect(options(args, '--mount')).toEqual([
    'type=volume,source=' + prefix + 'baseline-postgres,target=/run/qa-postgres,readonly,volume-nocopy',
  ]);
  expect(args).toContain('DB_NAME=cecelia_agents_qa_baseline_test');
  expect(args.some(arg => arg.includes('OPENAI_AGENTS') || arg.includes('/run/qa-openai'))).toBe(false);
  await service.stop();
});

it.each([{ wrongImage: true }, { wrongRevision: true }, { imageVolumes: true },
  { volumeOpt: true }, { wrongVolumeOwner: true }])('拒绝无法证明受管的镜像或 volume %#', async settings => {
  const { adapter, command } = fixture(settings);
  await expect(adapter.startRevision(candidate)).rejects.toThrow(/_unverified/);
  expect(command.mock.calls.some(([args]) => ['create', 'start', 'rm'].includes(args[0]))).toBe(false);
});

it.each([{ config: { NetworkMode: 'host' } }, { config: { ReadonlyRootfs: false } },
  { config: { PidsLimit: null } }, { config: { PortBindings: { '5221/tcp': [] } } },
  { config: { IpcMode: 'host' } }, { config: { Privileged: true } }, { mountDrift: true },
  { startFails: true }, { noCreateReceipt: true }, { wrongCreateId: true },
])('隔离失败或启动未确认时，只回收本次拥有的完整 Docker ID %#', async settings => {
  const { adapter, command } = fixture(settings);
  await expect(adapter.startRevision(candidate)).rejects.toThrow('poteto_qa_live_agents_container_');
  const removals = command.mock.calls.filter(([args]) => args[0] === 'rm');
  expect(removals).toHaveLength(1);
  expect(removals[0][0]).toEqual(['rm', '--force', dockerId]);
  if (settings.config || settings.mountDrift) {
    expect(command.mock.calls.some(([args]) => args[0] === 'start')).toBe(false);
  }
});

it('同运行并发的不同实例占用名称时，拒绝误删', async () => {
  const { adapter, command } = fixture({ nameCollision: true });
  await expect(adapter.startRevision(candidate)).rejects.toThrow('cleanup_unconfirmed');
  expect(command.mock.calls.some(([args]) => args[0] === 'rm')).toBe(false);
});

it('只执行固定容器内 HTTP 入口，将请求正文和令牌放入 stdin', async () => {
  const { adapter, command } = fixture();
  const service = await adapter.startRevision(candidate);
  const signal = AbortSignal.timeout(1000);
  const health = await service.request(healthPath, { signal });
  expect(await health.json()).toEqual({ status: 'healthy' });
  const body = '{"prompt":"QA"}';
  await service.request(agentsPath, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body, signal });
  const requests = command.mock.calls.filter(([args]) => args[0] === 'exec');
  expect(requests).toHaveLength(2);
  expect(requests[1][0].slice(0, 8)).toEqual(['exec', '--interactive', dockerId, '/usr/bin/env', '-i',
    '/usr/local/bin/node', '--input-type=commonjs', '-e']);
  expect(JSON.stringify(requests[1][0])).not.toContain(token);
  expect(JSON.parse(requests[0][1].stdin)).toEqual({ path: healthPath, method: 'GET' });
  expect(JSON.parse(requests[1][1].stdin)).toEqual({ path: agentsPath, method: 'POST', token, body });
  expect(requests[1][1]).toMatchObject({ signal, timeoutMs: 130_000 });

  await expect(service.request('https://example.test')).rejects.toThrow('request_invalid');
  await expect(service.request(healthPath + '?x=1')).rejects.toThrow('request_invalid');
  await expect(service.request(agentsPath, { method: 'POST', body })).rejects.toThrow('request_invalid');
  expect(command.mock.calls.filter(([args]) => args[0] === 'exec')).toHaveLength(2);
  await service.stop();
  await expect(service.request(healthPath)).rejects.toThrow('container_closed');
});

it.each(['{"body":"z===","status":200}', '{"body":"YQ==","status":204}', '{"body":"","status":99}',
  '{"body":"","status":200,"stderr":"private"}'])('拒绝不符合限界格式的请求回包 %#', async responseData => {
  const { adapter } = fixture({ responseData });
  const service = await adapter.startRevision(candidate);
  await expect(service.request(healthPath)).rejects.toThrow('response_invalid');
  await service.stop();
});

it('拒绝不规范的运行标识、宿主挂载路径和可变镜像标签', async () => {
  const { adapter, settings, command } = fixture();
  expect(() => createLiveAgentsDocker({ ...settings, runId: 'production' })).toThrow('configuration_invalid');
  expect(() => createLiveAgentsDocker({ ...settings, preloaderDirectory: '/protected/../elsewhere' }))
    .toThrow('configuration_invalid');
  expect(() => createLiveAgentsDocker({ ...settings, preloaderDirectory: '/protected,mount=elsewhere' }))
    .toThrow('configuration_invalid');
  await expect(adapter.startRevision({ ...candidate, image: 'cecelia-brain:latest' })).rejects.toThrow('request_invalid');
  expect(command).not.toHaveBeenCalled();
});
