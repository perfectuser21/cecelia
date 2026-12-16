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
    const forged = evaluateBaseAdmission(report, { profile: structuredClone(profile), nowMs: NOW_MS });
    expect(forged.reasons.map(reason => reason.code)).toContain('admission_profile_invalid');
  });
});

it.each([{ disk_min_free_gib: 11 }, { disk_max_used_percent: 90 }, { cpu_cores: 5 }, { extra: true }])(
  '登记的 Studio 资源与受控基线不符时拒绝准入 %j', async patch => {
    await withStudioRegistration(patch, profile => {
      expect(contract.validateRegisteredAdmissionProfile(profile)).toBe(false);
      const result = evaluateBaseAdmission(completeReport(profile), { profile, nowMs: NOW_MS });
      expect(result.reasons.map(reason => reason.code)).toContain('admission_profile_invalid');
    });
  },
);
