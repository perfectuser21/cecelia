import {completeReport as healthFixture,merge} from '../../__tests__/helpers/fleet-config-fs-fixture.js';
import {it,expect} from 'vitest';
import * as contract from './node-profile.js';
import {evaluateBaseAdmission} from './node-admission.js';
const NOW_MS=Date.now();
const completeReport=(profile,overrides={})=>healthFixture(profile,overrides,NOW_MS);
it('既有Mac目录OS版本可更新，部署canonical保持15.6.1且其它准入维度不得放宽',async()=>{
 const profile=contract.getNodeProfile('xian-mac-m4'),candidate=structuredClone(profile);candidate.version_policy.os='26.6.2';
 expect(contract.getDeploymentNodeProfile('xian-mac-m4').version_policy.os).toBe('15.6.1');expect(contract.validateNodeProfile(candidate)).toBe(false);
 const report=completeReport(candidate);expect(evaluateBaseAdmission(report,{profile:candidate,nowMs:NOW_MS}).base_admitted).toBe(false);
 const {directory}=await import('../../execution-directory/directory.js');const rows=structuredClone(directory.current().nodes);rows.find(n=>n.canonical_id==='xian-mac-m4').profile=candidate;await directory.refresh({pool:{query:async()=>({rows})}});const registered=contract.getNodeProfile('xian-mac-m4');expect(evaluateBaseAdmission(report,{profile:registered,nowMs:NOW_MS}).base_admitted).toBe(true);
 for(const [patch,code] of [[{os:{version:'27.0.0'}},'os_version_drift'],[{os:{version:'26.6.1'}},'os_version_below_floor'],[{time_sync:{synchronized:false}},'time_unsynchronized'],[{runner:{image_digest:'sha256:'+ 'b'.repeat(64)}},'runner_digest_drift']])expect(evaluateBaseAdmission(merge(report,patch),{profile:registered,nowMs:NOW_MS}).reasons.map(r=>r.code)).toContain(code);
 const lower=structuredClone(candidate);lower.resources.disk_min_free_gib=1;expect(evaluateBaseAdmission(report,{profile:lower,nowMs:NOW_MS}).base_admitted).toBe(false);
});

const studioId = 'us-mac-m4';
async function withStudioRegistration(patch, check) {
  const { directory, createExecutionDirectory } = await import('../../execution-directory/directory.js');
  const rows = structuredClone(directory.current().nodes);
  const node = rows.find(row => row.canonical_id === studioId);
  node.profile = merge(node.profile, {
    version_policy: { os: '27.0.1' },
    resources: { disk_min_free_gib: 10, disk_max_used_percent: 85, ...patch },
  });
  const snapshot = await createExecutionDirectory().refresh({ pool: { query: async () => ({ rows }) } });
  return directory.withSnapshot(snapshot, () => check(contract.getNodeProfile(studioId)));
}

it('已登记的 Studio 旧基线在准入客户端采用新双门槛，保留目录原对象和系统版本', async () => {
  const { createNodeAdmissionClient } = await import('./node-admission-client.js');
  await withStudioRegistration({}, async profile => {
    const report = completeReport(profile, { resources: { disk_free_bytes: 180 * 1024 ** 3, disk_used_percent: 90 } });
    const client = createNodeAdmissionClient({
      now: () => NOW_MS,
      fetchFn: async () => Response.json(report),
    });
    const admission = await client.getAdmission(studioId);
    expect(admission.reasons).toEqual([]);
    expect(admission.dispatch_ready).toBe(true);
    expect(contract.validateRegisteredAdmissionProfile(profile)).toBe(true);
    expect(contract.validateNodeProfile(profile)).toBe(false);
    expect(contract.getNodeProfile(studioId)).toBe(profile);
    expect(profile.resources).toMatchObject({ disk_min_free_gib: 10, disk_max_used_percent: 85 });
    for (const [patch, code] of [
      [{ resources: { disk_free_bytes: 180 * 1024 ** 3 - 1 } }, 'disk_free_below_floor'],
      [{ resources: { disk_used_percent: 90.1 } }, 'disk_usage_above_ceiling'],
      [{ os: { version: '27.0.0' } }, 'os_version_below_floor'],
    ]) {
      const result = evaluateBaseAdmission(merge(report, patch), { profile, nowMs: NOW_MS });
      expect(result.reasons.map(reason => reason.code)).toContain(code);
    }
    const effective = contract.resolveAdmissionProfile(profile);
    expect(Object.isFrozen(effective.resources)).toBe(true);
    expect(effective).toStrictEqual({
      ...profile,
      resources: { ...profile.resources, disk_min_free_gib: 180, disk_max_used_percent: 90 },
    });
    const forged = evaluateBaseAdmission(report, { profile: structuredClone(profile), nowMs: NOW_MS });
    expect(forged.reasons.map(reason => reason.code)).toContain('admission_profile_invalid');
  });
});

it.each([
  { disk_min_free_gib: 11 }, { disk_min_free_gib: 180 }, { disk_max_used_percent: 90 },
  { cpu_cores: 5 }, { memory_gib: 4 }, { cpu_pressure_max_percent: 99 },
  { memory_pressure_max_percent: 99 }, { extra: true },
])(
  '登记的 Studio 资源与受控基线不符时拒绝准入 %j', async patch => {
    await withStudioRegistration(patch, profile => {
      expect(contract.validateRegisteredAdmissionProfile(profile)).toBe(false);
      const result = evaluateBaseAdmission(completeReport(profile), { profile, nowMs: NOW_MS });
      expect(result.reasons.map(reason => reason.code)).toContain('admission_profile_invalid');
    });
  },
);

it('Studio 的数据目录与临时目录共用同一次磁盘采样时，Brain 和 Worker 均按更紧张的目录准入', async () => {
  const { probeDiskResources, createLocalResourceAdmission } = await import('../../../scripts/fleet-worker/local-resource-admission.cjs');
  const paths = ['/data', '/scratch'];
  const sample = (freeGiB, percent) => {
    const free = freeGiB * 1024 ** 2;
    const total = Math.round(free * 100 / (100 - percent));
    return `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk ${total} ${total - free} ${free} ${percent}% /`;
  };
  const output = {
    'sysctl -n hw.ncpu': '8',
    'sysctl -n hw.memsize': String(16 * 1024 ** 3),
    'sysctl -n vm.loadavg': '{ 1 2 3 }',
    'memory_pressure -Q': 'System-wide memory free percentage: 70%',
    'docker info --format {{json .}}': JSON.stringify({ NCPU: 8, MemTotal: 12 * 1024 ** 3 }),
    'df -kP /data': sample(211, 89),
  };
  const run = async (command, args) => ({ stdout: output[[command, ...args].join(' ')] });
  const guard = createLocalResourceAdmission({
    workerId: studioId, platform: 'darwin', diskPaths: paths, runCommand: run,
  });
  await withStudioRegistration({}, async profile => {
    for (const [free, percent, reason] of [
      [211, 89, null], [179, 75, 'disk_free_below_floor'],
      [220, 91, 'disk_usage_above_ceiling'], [180, 90, null],
    ]) {
      output['df -kP /scratch'] = sample(free, percent);
      const resources = await probeDiskResources({ run, paths });
      const report = completeReport(profile, { resources });
      const result = evaluateBaseAdmission(report, { profile, nowMs: NOW_MS });
      expect(result.dispatch_ready).toBe(reason === null);
      expect(result.reasons.map(item => item.code)).toEqual(reason ? [reason] : []);
      if (reason) await expect(guard()).rejects.toMatchObject({ code: 'attempt_local_capacity_exhausted' });
      else await expect(guard()).resolves.toBeUndefined();
    }
  });
});

it('Studio 登记升级后直接使用新资源档案，仍保留已登记系统版本', async () => {
  await withStudioRegistration({ disk_min_free_gib: 180, disk_max_used_percent: 90 }, profile => {
    expect(contract.resolveAdmissionProfile(profile)).toBe(profile);
    expect(evaluateBaseAdmission(completeReport(profile, {
      resources: { disk_free_bytes: 180 * 1024 ** 3, disk_used_percent: 90 },
    }), { profile, nowMs: NOW_MS }).dispatch_ready).toBe(true);
  });
});
