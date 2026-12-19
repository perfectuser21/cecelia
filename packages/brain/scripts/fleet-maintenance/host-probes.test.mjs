import assert from 'node:assert/strict';
import { test } from 'vitest';
import { HOST_IDS, probeFleet, probeHost } from './host-probes.mjs';

const LOCAL_OUTPUT = new Map([
  ['LocalHostName', 'r10-7macminivaultcom'],
  ['hw.model', 'Mac17,14'],
  ['/System/Volumes/Data', 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 2000000000 1840000000 160000000 92% /System/Volumes/Data'],
  ['hw.memsize', '137438953472'],
  ['-Q', 'System-wide memory free percentage: 82%'],
  ['vm.swapusage', 'total = 3072.00M used = 1608.00M free = 1464.00M (encrypted)'],
  ['hw.logicalcpu', '18'],
  ['vm.loadavg', '{ 4.59 4.34 5.65 }'],
]);
const LINUX_OUTPUT = 'disk 82445124 29183604 65%\nmemory 7930880 6132736 0\ncpu 4 0.08';

test('采集固定四个目标，分别保留 Darwin 和 Linux 的内存口径', async () => {
  const remoteAliases = [];
  const results = await probeFleet({
    localPlatform: 'darwin',
    async run(file, args) {
      if (file !== '/usr/bin/ssh') return LOCAL_OUTPUT.get(args.at(-1));
      assert.ok(args.includes('BatchMode=yes'));
      assert.ok(args.includes('StrictHostKeyChecking=yes'));
      assert.ok(args.includes('ClearAllForwardings=yes'));
      assert.ok(args.includes('ForwardAgent=no'));
      remoteAliases.push(args.at(-2));
      assert.match(args.at(-1), /test "\$\(uname -s\)" = Linux/);
      return LINUX_OUTPUT;
    },
  });
  assert.deepEqual(results.map(sample => sample.hostId), HOST_IDS);
  assert.deepEqual(remoteAliases, ['hk-vps', 'aliyun-cn-public', 'us-vps']);
  assert.equal(results.every(sample => sample.status === 'ok'), true);
  assert.deepEqual(results[0].memory, {
    totalBytes: 128 * 1024 ** 3,
    availableBytes: null,
    availablePercent: 82,
    swapUsedBytes: 1608 * 1024 ** 2,
    availabilityBasis: 'macos_memory_pressure',
  });
  assert.equal(results[0].disk.availableBytes, 160000000 * 1024);
  assert.deepEqual(results[0].cpu, { cores: 18, load1: 4.59 });
  assert.equal(results[1].memory.availableBytes, 6132736 * 1024);
  assert.equal(results[1].memory.availabilityBasis, 'linux_memavailable');
  assert.equal(results[1].disk.usedPercent, 65);
  assert.deepEqual(results[1].cpu, { cores: 4, load1: 0.08 });
});

test('未知目标会在启动任何命令之前被拒绝', async () => {
  for (const hostId of ['__proto__', 'hk-vps; echo injected', '-oProxyCommand=x', {}, null]) {
    await assert.rejects(probeHost(hostId, { run: () => assert.fail('不应启动命令') }), /unknown_host/);
  }
});

test('拒绝从其他 Mac 或 Linux 冒充 Studio 采样', async () => {
  const commands = [];
  const run = async (_file, args) => {
    const key = args.at(-1);
    commands.push(key);
    return key === 'LocalHostName' ? 'another-mac' : LOCAL_OUTPUT.get(key);
  };
  const sample = await probeHost('studio', { run, localPlatform: 'darwin' });
  assert.equal(sample.status, 'unavailable');
  assert.equal(sample.errorCode, 'host_identity_mismatch');
  assert.deepEqual(commands, ['LocalHostName', 'hw.model']);
  const linux = await probeHost('studio', { run, localPlatform: 'linux' });
  assert.equal(linux.errorCode, 'host_identity_mismatch');
  assert.equal(commands.length, 2);
});

test('各目标独立返回 SSH 失败、超时和无效采样，错误文本不进入回执', async () => {
  const results = await probeFleet({
    localPlatform: 'darwin',
    async run(file, args) {
      if (file !== '/usr/bin/ssh') return LOCAL_OUTPUT.get(args.at(-1));
      const alias = args.at(-2);
      if (alias === 'hk-vps') throw Object.assign(new Error('remote sensitive text'), { code: 255 });
      if (alias === 'aliyun-cn-public') throw Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });
      return 'disk 0 0 0%\nmemory 0 999 0\ncpu 0 NaN';
    },
  });
  assert.equal(results[0].status, 'ok');
  assert.deepEqual(results.slice(1).map(sample => sample.errorCode), ['ssh_failed', 'probe_timeout', 'invalid_probe_output']);
  assert.doesNotMatch(JSON.stringify(results), /remote sensitive text/);
});
