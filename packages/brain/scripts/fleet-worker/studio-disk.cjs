'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Worker, workerData, parentPort } = require('node:worker_threads');

const STUDIO = 'us-mac-m4';
const day = time => new Date(time).toISOString().slice(0, 10);
const bytes = value => Number.isSafeInteger(value) && value >= 0;
const missing = Object.freeze({ status: 'missing' });

function projectStudioDisk(value, now = Date.now()) {
  if (value?.machineId !== STUDIO || typeof value.sampledAt !== 'string') return missing;
  const { sampledAt, totalBytes, availableBytes, deltaBytes, agents, unknownBytes, partial } = value;
  const time = Date.parse(sampledAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== sampledAt || time > now + 30_000
      || !bytes(totalBytes) || !totalBytes || !bytes(availableBytes) || availableBytes > totalBytes
      || !(deltaBytes === null || Number.isSafeInteger(deltaBytes))
      || !bytes(unknownBytes) || typeof partial !== 'boolean' || !Array.isArray(agents)
      || agents.length > 3 || agents.some(row => !['codex','claude','grok'].includes(row?.agent) || !bytes(row.bytes))
      || new Set(agents.map(row => row.agent)).size !== agents.length) return missing;
  return {
    status: day(time) === day(now) ? 'fresh' : 'stale',
    machineId: STUDIO, sampledAt, totalBytes, availableBytes, deltaBytes,
    alert: deltaBytes >= 10 * 1024 ** 3,
    agents: agents.map(({agent, bytes}) => ({agent, bytes})), unknownBytes, partial,
  };
}

function readReport(file, now) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size < 4096) {
      return projectStudioDisk(JSON.parse(fs.readFileSync(file, 'utf8')), now);
    }
  } catch {}
  return missing;
}

function collect({ roots, now, volume }, publish, statfs = fs.statfsSync) {
  const directory = path.join(roots.dataRoot, 'studio-disk');
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  if (!fs.lstatSync(directory).isDirectory()) throw Error('invalid_report_directory');
  const name = STUDIO + '-' + day(now) + '.json';
  const target = path.join(directory, name);
  const current = readReport(target, now);
  if (current.status === 'fresh') return publish(current);
  const previousName = fs.readdirSync(directory)
    .filter(file => /^us-mac-m4-\d{4}-\d{2}-\d{2}\.json$/.test(file) && file < name).sort().pop();
  const previous = previousName ? readReport(path.join(directory, previousName), now) : missing;
  if (previous.status === 'stale') publish(previous);
  const { blocks, bsize, bavail } = statfs(volume);
  const totalBytes = blocks * bsize;
  const availableBytes = bavail * bsize;
  const deltaBytes = previous.sampledAt?.startsWith(day(now - 86400000))
    ? totalBytes - availableBytes - (previous.totalBytes - previous.availableBytes) : null;
  const report = projectStudioDisk({
    machineId: STUDIO, sampledAt: new Date(now).toISOString(), totalBytes, availableBytes, deltaBytes,
    ...require('./studio-usage.cjs').scanUsage(roots),
  }, now);
  if (report.status !== 'fresh') throw Error('invalid_report');
  const staged = path.join(directory, randomUUID());
  fs.writeFileSync(staged, JSON.stringify(report), { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(staged, target);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return publish(readReport(target, now));
  } finally {
    fs.unlinkSync(staged);
  }
  publish(report, report.alert);
}

function createStudioSampler(roots, volume = '/System/Volumes/Data') {
  let latest = missing;
  let running = false;
  let retryAfter = 0;
  return (now = Date.now()) => {
    const report = projectStudioDisk(latest, now);
    if (!running && report.status !== 'fresh' && now >= retryAfter) {
      retryAfter = now + 300_000;
      try {
        const thread = new Worker(__filename, {
          workerData: { studioSample: { roots, now, volume } },
          resourceLimits: { maxOldGenerationSizeMb: 128 },
        });
        running = true;
        const timeout = setTimeout(() => thread.terminate(), 120_000).unref();
        thread.on('message', result => {
          latest = result;
          if (result.status === 'fresh') retryAfter = 0;
        });
        thread.on('error', () => console.warn('[studio-disk] sample failed'));
        thread.on('exit', () => { clearTimeout(timeout); running = false; });
        thread.unref();
      } catch {
        console.warn('[studio-disk] sampler unavailable');
      }
    }
    return report;
  };
}

if (require.main === module && workerData?.studioSample) {
  collect(workerData.studioSample, (report, notify) => {
    if (notify) console.warn('[studio-disk-growth]', report.machineId, report.sampledAt, report.deltaBytes);
    parentPort.postMessage(report);
  });
}

module.exports = { collect, createStudioSampler, projectStudioDisk, STUDIO };
