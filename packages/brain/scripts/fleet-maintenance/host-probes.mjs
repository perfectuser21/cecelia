import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const HOSTS = Object.freeze({
  studio: { platform: 'darwin', hostname: 'r10-7macminivaultcom', model: 'Mac17,14' },
  'hk-vps': { platform: 'linux', sshAlias: 'hk-vps' },
  'hz-production': { platform: 'linux', sshAlias: 'aliyun-cn-public' },
  'us-vps': { platform: 'linux', sshAlias: 'us-vps' },
});

export const HOST_IDS = Object.freeze(Object.keys(HOSTS));

const execute = promisify(execFile);
const KIB = 1024;
const SSH_OPTIONS = [
  '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'ForwardAgent=no',
  '-o', 'PermitLocalCommand=no',
];

// 固定命令，远端只回传合计指标，不回传进程参数、文件名或环境变量。
const LINUX_PROBE = `set -eu
export LC_ALL=C
test "$(uname -s)" = Linux
df -Pk / | awk 'NR == 2 { print "disk", $2, $4, $5 }'
awk '
  $1 == "MemTotal:" { total = $2 }
  $1 == "MemAvailable:" { available = $2 }
  $1 == "SwapTotal:" { swapTotal = $2 }
  $1 == "SwapFree:" { swapFree = $2 }
  END {
    if (total == "" || available == "" || swapTotal == "" || swapFree == "") exit 1
    print "memory", total, available, swapTotal - swapFree
  }
' /proc/meminfo
printf 'cpu %s %s\n' "$(getconf _NPROCESSORS_ONLN)" "$(cut -d ' ' -f 1 /proc/loadavg)"
`;

async function runCommand(file, args) {
  const env = { LC_ALL: 'C' };
  for (const key of ['HOME', 'PATH', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const { stdout } = await execute(file, args, {
    timeout: 12_000,
    maxBuffer: 32 * KIB,
    encoding: 'utf8',
    env,
  });
  return stdout.trim();
}

function integer(value) {
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

function bytesFromKib(value) {
  const n = integer(value);
  return n !== null && Number.isSafeInteger(n * KIB) ? n * KIB : null;
}

function diskMetrics([total, available, percent]) {
  const totalBytes = bytesFromKib(total);
  const availableBytes = bytesFromKib(available);
  const usedPercent = integer(percent?.match(/^(\d+)%$/)?.[1]);
  if (!totalBytes || availableBytes === null || availableBytes > totalBytes || usedPercent === null) return null;
  return { totalBytes, availableBytes, usedPercent };
}

function cpuMetrics([count, load]) {
  const cores = integer(count);
  if (!cores || !/^\d+(?:\.\d+)?$/.test(load)) return null;
  const load1 = Number(load);
  return Number.isFinite(load1) ? { cores, load1 } : null;
}

function linuxMetrics(stdout) {
  const lines = stdout.split('\n').map(line => line.trim().split(/\s+/));
  if (lines.length !== 3 || lines.map(line => line[0]).join(' ') !== 'disk memory cpu') return null;
  const disk = diskMetrics(lines[0].slice(1));
  const [totalBytes, availableBytes, swapUsedBytes] = lines[1].slice(1).map(bytesFromKib);
  const cpu = cpuMetrics(lines[2].slice(1));
  if (!disk || !totalBytes || !Number.isSafeInteger(availableBytes) || availableBytes > totalBytes
      || !Number.isSafeInteger(swapUsedBytes) || !cpu) return null;
  return {
    disk,
    memory: {
      totalBytes,
      availableBytes,
      availablePercent: Math.round(availableBytes / totalBytes * 100),
      swapUsedBytes,
      availabilityBasis: 'linux_memavailable',
    },
    cpu,
  };
}

function parseDarwinSwap(stdout) {
  const [, value, unit] = stdout.match(/\bused\s*=\s*(\d+(?:\.\d+)?)\s*([BKMGTP])/i) ?? [];
  if (!unit) return null;
  const bytes = Math.round(Number(value) * KIB ** 'BKMGTP'.indexOf(unit.toUpperCase()));
  return Number.isSafeInteger(bytes) ? bytes : null;
}

async function studioMetrics(run, localPlatform, host) {
  if (localPlatform !== 'darwin') return { errorCode: 'host_identity_mismatch' };
  const [hostname, model] = await Promise.all([
    run('/usr/sbin/scutil', ['--get', 'LocalHostName']),
    run('/usr/sbin/sysctl', ['-n', 'hw.model']),
  ]);
  if (hostname !== host.hostname || model !== host.model) return { errorCode: 'host_identity_mismatch' };

  const [diskRaw, total, pressure, swap, cores, load] = await Promise.all([
    run('/bin/df', ['-Pk', '/System/Volumes/Data']),
    run('/usr/sbin/sysctl', ['-n', 'hw.memsize']),
    run('/usr/bin/memory_pressure', ['-Q']),
    run('/usr/sbin/sysctl', ['-n', 'vm.swapusage']),
    run('/usr/sbin/sysctl', ['-n', 'hw.logicalcpu']),
    run('/usr/sbin/sysctl', ['-n', 'vm.loadavg']),
  ]);
  const [, totalBlocks, , availableBlocks, diskUsedPercent] = diskRaw.split('\n')[1]?.trim().split(/\s+/) ?? [];
  const disk = diskMetrics([totalBlocks, availableBlocks, diskUsedPercent]);
  const totalBytes = integer(total);
  const availablePercent = integer(pressure.match(/System-wide memory free percentage:\s*(\d+)%/)?.[1]);
  const swapUsedBytes = parseDarwinSwap(swap);
  const cpu = cpuMetrics([cores, load.match(/^\{\s*(\d+(?:\.\d+)?)(?:\s|\})/)?.[1]]);
  if (!disk || !totalBytes || availablePercent === null || availablePercent > 100 || swapUsedBytes === null || !cpu) {
    return { errorCode: 'invalid_probe_output' };
  }
  return {
    disk,
    memory: { totalBytes, availableBytes: null, availablePercent, swapUsedBytes, availabilityBasis: 'macos_memory_pressure' },
    cpu,
  };
}

export async function probeHost(hostId, { run = runCommand, localPlatform = process.platform } = {}) {
  if (typeof hostId !== 'string' || !Object.hasOwn(HOSTS, hostId)) throw new Error('unknown_host');
  const host = HOSTS[hostId];
  const identity = { hostId, sampledAt: new Date().toISOString(), platform: host.platform };
  const unavailable = errorCode => ({ ...identity, status: 'unavailable', errorCode });
  try {
    const sample = host.sshAlias
      ? linuxMetrics(await run('/usr/bin/ssh', [...SSH_OPTIONS, host.sshAlias, LINUX_PROBE]))
      : await studioMetrics(run, localPlatform, host);
    if (!sample || sample.errorCode) return unavailable(sample?.errorCode ?? 'invalid_probe_output');
    return { ...identity, status: 'ok', ...sample };
  } catch (error) {
    if (error?.killed && error.signal === 'SIGTERM') return unavailable('probe_timeout');
    return unavailable(host.sshAlias && error?.code === 255 ? 'ssh_failed' : 'probe_failed');
  }
}

export function probeFleet(options) {
  return Promise.all(HOST_IDS.map(hostId => probeHost(hostId, options)));
}
