// 隔离核验。受信调用方提供同仓只读 GitHub 客户端，禁止把候选自报当主线事实。
import { verifyMixedStage } from './poteto-qa-mixed-stage.mjs';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
function requireFact(ok, code) {
  if (!ok) throw new Error('poteto_qa_readback_' + code);
}

export function splitMainReadback(criterion) {
  const after = '主线读回';
  requireFact(typeof criterion === 'string' && /[、，；。]\s*主线读回(?=\s*(?:[。；，、]|$))/u.test(criterion)
    && criterion.indexOf(after) === criterion.lastIndexOf(after), 'ambiguous_clause');
  const before = criterion.replace(after, '');
  requireFact(/[\p{L}\p{N}]/u.test(before), 'missing_precondition');
  return { criterion, before, after };
}

export async function readMainMerge({repo,pr,base,head}, get) {
  requireFact(Number.isSafeInteger(pr) && pr > 0 && sha(base) && sha(head) && base !== head,'identity');
  const pull = await get('pulls/' + pr);
  requireFact(pull?.number === pr && pull.base?.repo?.full_name === repo && pull.base.ref === 'main'
    && pull.base.sha === base && pull.head?.sha === head, 'pull_drift');
  if (pull.state === 'open' && pull.merged === false) return null;
  const merge_sha = pull.merge_commit_sha;
  requireFact(pull.state === 'closed' && pull.merged === true && sha(merge_sha) && merge_sha !== base,'unmerged');
  const merged = await get('commits/' + merge_sha);
  const parents = merged?.parents;
  requireFact(merged?.sha === merge_sha && Array.isArray(parents) && parents[0]?.sha === base
    && (parents.length === 1 || parents.length === 2 && parents[1]?.sha === head), 'parent_mismatch');
  const candidate = await get('commits/' + head);
  const tree = candidate?.commit?.tree?.sha;
  requireFact(candidate?.sha === head && sha(tree) && merged.commit?.tree?.sha === tree, 'tree_mismatch');
  const lineage = await get('compare/' + merge_sha + '...main');
  requireFact(['ahead','identical'].includes(lineage?.status)
    && lineage.merge_base_commit?.sha === merge_sha, 'not_on_main');
  return { repo, pr, base, head, branch:'main', merged:true, merge_sha };
}

// 只接受来自 liveQaStageContext 的冻结上下文。仅返回诊断，不签发或登记任何凭证。
export function checkMixedReadback({context, get, verifyPlan, verifyBefore, verifyAfter}) {
  const snapshot = structuredClone(context);
  const plan = splitMainReadback(snapshot.stagePending[0]);
  return verifyMixedStage({context:snapshot,plan,verifyPlan,verifyBefore,verifyAfter,
    readMerge:()=>readMainMerge(snapshot.identity,get)});
}
