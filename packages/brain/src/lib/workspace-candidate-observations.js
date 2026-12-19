import {UUID, evaluateReleaseObservation, evidenceHash, requireEvidence} from './release-index.js';

const TARGETS = ['mmv', 'xian-m4'];
const REPO = 'perfectuser21/zenithjoy-workspace';
const ATTEMPT = /^github:([1-9]\d*):([1-9]\d*):([1-9]\d*):candidate$/;

// 同一快照内同时考虑声明目标和实测目标。先选最新再验证，不能回退到旧成功。
// 同机同时刻出现多份观测时让上层拒绝，不能按 UUID 猜测实际生效顺序。
const LATEST = `
  SELECT to_jsonb(v) AS release, to_jsonb(o) AS observation
    FROM unnest($2::text[]) AS hosts(host)
    CROSS JOIN LATERAL (
      SELECT obs.* FROM release_observations obs
      JOIN release_versions ver ON ver.id = obs.release_id
      WHERE (ver.environment = $1 AND ver.target = hosts.host)
         OR (obs.payload->>'environment' = $1 AND obs.payload->>'target' = hosts.host)
      ORDER BY obs.observed_at DESC FETCH FIRST 1 ROW WITH TIES
    ) AS o
    JOIN release_versions v ON v.id = o.release_id`;

function checkHost({release: r, observation: o}, environment, target, sha) {
  const p = o.payload;
  requireEvidence(UUID.test(r.id) && UUID.test(o.id) && o.release_id === r.id &&
    r.environment === environment && r.target === target &&
    p.environment === environment && p.target === target, 'Workspace 发布目标或身份不符');
  requireEvidence(r.manifest_sha256 === evidenceHash({environment, target, payload: r.payload}) &&
    o.payload_sha256 === evidenceHash(p), 'Workspace 发布或观测摘要不符');
  requireEvidence(o.collector === 'phone-adb-deployer' &&
    /^deployment-sha256:[a-f0-9]{64}$/.test(o.evidence_ref) &&
    o.event_key === o.attempt_key + ':' + target &&
    ['collector', 'attempt_key', 'event_key', 'evidence_ref'].every(key =>
      typeof o[key] === 'string' && o[key] === p[key]) &&
    typeof p.observed_at === 'string' && new Date(o.observed_at).toISOString() === p.observed_at,
  'Workspace 安装事件无效');
  const verification = r.payload.verification;
  requireEvidence(['status', 'definition_status', 'step_coverage_status', 'ci_status']
    .every(key => verification?.[key] === 'verified') &&
    Array.isArray(verification.gaps) && verification.gaps.length === 0 &&
    evaluateReleaseObservation(r, o).deployed, 'Workspace 发布未验证或实际组件漂移');
  // 冻结技能可以引用旧提交，但本次仓库版本不可缺失。
  const components = p.components;
  requireEvidence(components.filter(c => c.kind === 'repo' && c.repo === REPO && c.revision === sha).length === 1 &&
    components.some(c => ['code', 'skill'].includes(c.kind) && c.repo === REPO && c.revision === sha &&
      c.path && /^sha256:[0-9a-f]{64}$/.test(c.digest)), 'Workspace 本次候选组件缺失');
  return {target, release_id: r.id, observation_id: o.id,
    manifest_sha256: r.manifest_sha256, observed_at: p.observed_at};
}

export async function readWorkspaceObservations(db, mergeSha) {
  requireEvidence(typeof mergeSha === 'string' && /^[a-f0-9]{40}$/.test(mergeSha), 'Workspace 合并提交无效');
  const environment = 'staging:' + mergeSha;
  const {rows} = await db.query(LATEST, [environment, TARGETS]);
  requireEvidence(rows.length === TARGETS.length, 'Workspace 双机观测缺失或歧义');
  const hosts = TARGETS.map(target => {
    const matches = rows.filter(row => row.release.target === target);
    requireEvidence(matches.length === 1, 'Workspace 双机目标不唯一');
    return checkHost(matches[0], environment, target, mergeSha);
  });
  const key = rows[0].observation.attempt_key;
  const match = ATTEMPT.exec(key);
  requireEvidence(match && rows.every(row => row.observation.attempt_key === key) &&
    new Set(hosts.map(host => host.observation_id)).size === 2 &&
    new Set(hosts.map(host => host.release_id)).size === 2, 'Workspace 双机安装批次不一致');
  const ids = match.slice(1).map(Number);
  requireEvidence(ids.every(Number.isSafeInteger), 'Workspace 安装批次超出整数范围');
  const [pilot, run, attempt] = ids;
  return {pilot, run, attempt, hosts};
}
