/** 所有文件钉在同一 commit；完整解析和验证后才允许同步器开启写事务。 */
import { load as loadYaml } from './yaml-compat.js';
import { stepSha256 as hash } from '../../scripts/sync-steps-from-workspace.mjs';
const IDENT = /^[a-zA-Z0-9_-]+$/;
export const contractPath = cap => `product-map/contracts/${cap}.yaml`;

export async function loadActivityContracts(registrations, digest, fetchFile, registeredOwners = registrations) {
  const docs = new Map(), loading = new Set();
  async function load(cap, path = contractPath(cap)) {
    if (!IDENT.test(cap)) throw new Error(`无效能力: ${cap}`);
    if (loading.has(cap)) return; // 解析阶段拒绝循环，而非网络递归。
    if (docs.has(cap)) return;
    loading.add(cap);
    const doc = loadYaml(await fetchFile(path));
    if ((doc?.contract_key ?? doc?.capability) !== cap || !IDENT.test(doc?.capability || '') || !Array.isArray(doc.activities)) throw new Error(`契约能力映射无效: ${cap}`);
    docs.set(cap,doc);
    for (const a of doc.activities) {
      if (a.ref !== undefined) {
        if (typeof a.ref !== 'string' || !/^[\w-]+\.[\w-]+$/.test(a.ref) || Object.keys(a).some(k => k !== 'ref')) throw new Error(`无效引用: ${a.ref}`);
        await load(a.ref.split('.')[0]);
      } else if (!IDENT.test(a.key || '') || !Number.isInteger(a.order) || a.order < 1 || !a.name) throw new Error(`无效活动: ${cap}`);
    }
    loading.delete(cap);
  }
  for (const w of registrations) {
    if (w.source_path !== contractPath(w.source_capability)) throw new Error(`来源路径映射无效: ${w.key}`);
    await load(w.source_capability,w.source_path);
    if (docs.get(w.source_capability).workflow !== w.source_workflow) throw new Error(`来源工作流映射无效: ${w.key}`);
    const doc = docs.get(w.source_capability);
    const actualOwners=registeredOwners.filter(row=>row.id===w.id&&row.key===w.key&&row.capability_id===w.capability_id
      &&row.source_repo===w.source_repo&&row.source_capability===w.source_capability&&row.source_path===w.source_path&&row.source_workflow===w.source_workflow);
    const actual=Object.hasOwn(w,'capability_code')?w:actualOwners.length===1?actualOwners[0]:null;
    if (actual && Object.hasOwn(actual, 'capability_code')) {
      if (!w.capability_id || !actual.capability_code || doc.capability !== actual.capability_code) {
        throw new Error(`流程契约能力归属无效: ${w.key}`);
      }
    } else if (doc.contract_key) {
      const owners = registeredOwners.filter(row => row.source_capability === doc.capability);
      const owner = owners.length === 1 ? owners[0] : null;
      if (!owner?.capability_id || owner.source_repo !== w.source_repo || owner.capability_id !== w.capability_id) {
        throw new Error(`流程契约能力归属无效: ${w.key}`);
      }
    }
  }
  for (const w of registeredOwners) {
    const doc=docs.get(w.source_capability);
    if (doc && (w.source_path !== contractPath(w.source_capability) || doc.workflow !== w.source_workflow)) throw new Error(`来源工作流映射无效: ${w.key}`);
    if (doc && ((doc.brain_workflow_key !== undefined && doc.brain_workflow_key !== w.key)
      || (doc.source_repo !== undefined && doc.source_repo !== w.source_repo))) throw new Error(`契约显式身份映射冲突: ${w.key}`);
  }
  function resolve(cap,key,trail = []) {
    const identity = `${cap}.${key}`;
    if (trail.includes(identity)) throw new Error(`循环引用: ${[...trail,identity].join(' → ')}`);
    const matches = docs.get(cap)?.activities.filter(a => (a.key || a.ref?.split('.')[1]) === key) || [];
    if (matches.length !== 1) throw new Error(`引用不存在或重复: ${identity}`);
    const a = matches[0];
    if (a.ref) return resolve(...a.ref.split('.'),[...trail,identity]);
    return { ...a,from:cap };
  }
  const expanded = new Map();
  for (const [cap,doc] of docs) {
    const activities = doc.activities.map(a => resolve(cap,a.key || a.ref.split('.')[1]));
    if (new Set(activities.map(a=>a.key)).size !== activities.length || new Set(activities.map(a=>a.order)).size !== activities.length) throw new Error(`活动槽位或顺序重复: ${cap}`);
    const want = digest?.capabilities?.[cap];
    if (!want || want.sha256 !== hash({...doc,activities}) || Object.keys(want.activities || {}).length !== activities.length
      || activities.some(a=>want.activities[a.key]!==hash(a))) throw new Error(`契约 digest 校验失败: ${cap}`);
    expanded.set(cap,activities);
  }
  return registrations.map(workflow => ({ workflow, contract:docs.get(workflow.source_capability), activities: expanded.get(workflow.source_capability).map((activity,i) => ({
    activity, source_ref: docs.get(workflow.source_capability).activities[i].ref || null,
    sha256: hash(activity),
  })) }));
}
