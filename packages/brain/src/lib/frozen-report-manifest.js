import { createHash } from 'node:crypto';

const managed = {
  work_kind:'coding_mutation', executor:'codex', orchestrator:'codex-bridge',
  director_request:true, repo:'cecelia', base_repo:'perfectuser21/cecelia',
};
const run = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const group = /^[A-Za-z0-9_-]+[.]log$/;
const unsafe = /[\\\r\n]|\/[.]{1,2}\/|\/\//;
const identity = ['task_id','head_sha','actor','pr_url'];
const stageIdentity = [...identity, 'playbook', 'source_revision'];

export function requiresFrozenManifestCheck(task) {
  const {ship_candidate:c, coding_pathway_verification:proof} = task.result;
  const meta = c.evidence[0]?.path;
  if (task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || !Object.entries(managed).every(([key, value]) => task.payload[key] === value)
    || proof?.verdict !== 'pass' || !Array.isArray(proof.evidence)
    || typeof meta !== 'string' || !meta.endsWith('meta.log')) return false;
  const prefix = meta.slice(0, -'meta.log'.length);
  const direct = proof.evidence.filter(row => typeof row?.sha256 === 'string'
    && c.dod_evidence[row.criterion] === row.sha256);
  const manifest = prefix + 'sha256.txt';
  if (!direct.some(row => row.ref === manifest)) return false;
  if (c.evidence.some(file => !direct.some(row => row.ref === file?.path && row.sha256 === file?.sha256))) return true;

  const stage = task.result.coding_pathway_stage_verification;
  if (stage?.stage !== 'candidate' || stage.verdict !== 'recorded' || !Array.isArray(stage.evidence)
    || !identity.every(key => stage[key] === c[key])
    || !stageIdentity.every(key => typeof stage[key] === 'string' && stage[key] === proof[key])) return false;
  const frozen = new Set(stage.evidence.filter(row => typeof row?.ref === 'string' && typeof row.criterion === 'string'
    && direct.some(item => item.ref === row.ref && item.sha256 === row.sha256 && item.criterion === row.criterion))
    .map(row => row.ref));
  const paths = new Set(c.evidence.map(file => file?.path));
  const head = prefix + 'candidate-';
  return frozen.has(manifest) && c.evidence.some(file => typeof file?.path === 'string'
    && frozen.has(file.path) && file.path.startsWith(head)
    && !paths.has(prefix + 'base-' + file.path.slice(head.length)));
}

export function validFrozenManifest(task, selection) {
  const {ship_candidate:c, coding_pathway_verification:proof} = task.result;
  const files = c.evidence, meta = files[0], manifest = files.at(-1);
  const pairs = (files.length - 2) / 2;
  if (!Number.isInteger(pairs) || pairs < 1 || typeof c.current_run_id !== 'string' || !run.test(c.current_run_id)
    || !identity.every(key => typeof proof[key] === 'string' && proof[key] === c[key])
    || proof.playbook !== selection.playbook || proof.source_revision !== selection.source_revision
    || proof.evidence.length !== selection.acceptance.length) return false;

  const paths = new Map(), hashes = new Set();
  for (const file of files) {
    if (typeof file?.path !== 'string' || unsafe.test(file.path) || paths.has(file.path) || hashes.has(file.sha256)
      || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)
      || !file.base_sha || file.base_sha !== meta.base_sha || !file.verifier || file.verifier !== meta.verifier
      || file.head_sha !== c.head_sha) return false;
    paths.set(file.path, file.sha256);
    hashes.add(file.sha256);
  }
  if (!proof.evidence.every((row, i) => row?.criterion === selection.acceptance[i]
    && paths.has(row.ref) && paths.get(row.ref) === row.sha256 && c.dod_evidence[row.criterion] === row.sha256)
    || !proof.evidence.some(row => row.ref === manifest.path)) return false;

  const prefix = meta.path.slice(0, -'meta.log'.length);
  if (manifest.path !== prefix + 'sha256.txt') return false;
  const hash = createHash('sha256');
  const append = file => hash.update(file.sha256 + '  ' + file.path + '\n');
  // 冻结数组先列候选再列基线，原清单则从末组起逐组列基线和候选，最后列元数据。
  for (let i = pairs; i > 0; i--) {
    const base = files[i + pairs], candidate = files[i];
    const suffix = base.path.slice((prefix + 'base-').length);
    if (!group.test(suffix) || base.path !== prefix + 'base-' + suffix
      || candidate.path !== prefix + 'candidate-' + suffix) return false;
    append(base);
    append(candidate);
  }
  append(meta);
  return hash.digest('hex') === manifest.sha256;
}

export function frozenManifestSql({rows, acceptance, arrayElements, arrayEvery, standard}) {
  const proof = "verification->'evidence'";
  const files = "candidate->'evidence'";
  const prefix = "left(candidate#>>'{evidence,0,path}',-length('meta.log'))";
  const frozenRef = ref => `EXISTS (SELECT 1 FROM ${arrayElements("stage_verification->'evidence'")} AS s(entry)
    JOIN ${arrayElements(proof)} AS v(row) ON v.row->'criterion' = entry->'criterion'
      AND v.row->'ref' = entry->'ref' AND v.row->'sha256' = entry->'sha256'
    WHERE entry->>'ref' = ${ref} AND jsonb_typeof(entry->'sha256') = 'string'
      AND jsonb_typeof(entry->'criterion') = 'string' AND jsonb_typeof(entry->'ref') = 'string'
      AND entry->'sha256' = candidate->'dod_evidence'->(entry->>'criterion'))`;
  const line = file => `(${file}->>'sha256') || '  ' || (${file}->>'path') || chr(10)`;
  return `CASE WHEN tasks.task_type = 'codex_dev' AND to_jsonb(tasks)->>'executor_kind' = 'external-worker'
    AND tasks.payload @> '${JSON.stringify(managed)}'::jsonb AND verification->>'verdict' = 'pass'
    AND candidate#>>'{evidence,0,path}' LIKE '%meta.log'
    AND EXISTS (SELECT 1 FROM ${arrayElements(proof)} AS v(row)
      WHERE v.row->>'ref' = ${prefix} || 'sha256.txt' AND jsonb_typeof(v.row->'sha256') = 'string'
        AND v.row->'sha256' = candidate->'dod_evidence'->(v.row->>'criterion'))
    AND EXISTS (SELECT 1 FROM ${rows} AS f(doc)
      WHERE NOT EXISTS (SELECT 1 FROM ${arrayElements(proof)} AS v(row)
        WHERE v.row->'ref' = doc->'path' AND v.row->'sha256' = doc->'sha256'
          AND candidate->'dod_evidence'->(v.row->>'criterion') = doc->'sha256')
      OR (starts_with(doc->>'path', ${prefix} || 'candidate-')
        AND stage_verification @> '{"stage":"candidate","verdict":"recorded"}'::jsonb
        AND ${identity.map(key => `stage_verification->'${key}' = candidate->'${key}'`).join(' AND ')}
        AND ${stageIdentity.map(key => `jsonb_typeof(stage_verification->'${key}') = 'string' AND stage_verification->'${key}' = verification->'${key}'`).join(' AND ')}
        AND ${frozenRef(`${prefix} || 'sha256.txt'`)} AND ${frozenRef("doc->>'path'")}
        AND NOT EXISTS (SELECT 1 FROM ${rows} AS b(file)
          WHERE file->>'path' = ${prefix} || 'base-' || substr(doc->>'path',length(${prefix} || 'candidate-')+1))))
  THEN EXISTS (
    WITH bundle AS (
      SELECT ${files} AS files, ${files}->0 AS meta, ${files}->-1 AS manifest,
        ${prefix} AS prefix,
        (count(*)::int - 2) / 2 AS pairs
      FROM ${rows} AS f(doc)
      HAVING count(*) >= 4 AND count(*) % 2 = 0
        AND count(DISTINCT doc->'path') = count(*) AND count(DISTINCT doc->'sha256') = count(*)
        AND bool_and((doc->>'path' !~ '${unsafe.source}' AND doc->>'sha256' ~ '^[0-9a-f]{64}$'
          AND jsonb_typeof(doc->'base_sha') = 'string' AND doc->'base_sha' = candidate#>'{evidence,0,base_sha}'
          AND jsonb_typeof(doc->'verifier') = 'string' AND doc->'verifier' = candidate#>'{evidence,0,verifier}'
          AND doc->'head_sha' = candidate->'head_sha') IS TRUE)
    )
    SELECT 1 FROM bundle
    WHERE candidate->>'current_run_id' ~ '${run.source}'
      AND ${identity.map(key => `verification->'${key}' = candidate->'${key}'`).join(' AND ')}
      AND verification->'playbook' = coalesce(selection.code->'playbook', selection.code->'play')
      AND verification->'source_revision' = coalesce(selection.code->'source_revision', selection.code->'upstream_sha')
      AND ${acceptance} = (SELECT jsonb_agg(v.row->'criterion' ORDER BY ord) FROM ${arrayElements(proof)} WITH ORDINALITY AS v(row,ord))
      AND ${arrayEvery(proof, `item.value->'sha256' = candidate->'dod_evidence'->(item.value->>'criterion')
        AND EXISTS (SELECT 1 FROM ${rows} AS f(doc)
          WHERE doc->'path' = item.value->'ref' AND doc->'sha256' = item.value->'sha256')`)}
      AND manifest->>'path' = prefix || 'sha256.txt'
      AND manifest->>'sha256' = (
        SELECT encode(sha256(convert_to(string_agg(${line('base')} || ${line('head')}, '' ORDER BY i DESC)
          || ${line('meta')}, 'UTF8')), 'hex')
        FROM generate_series(1, pairs) AS idx(i)
        CROSS JOIN LATERAL (SELECT files->(i+pairs) AS base, files->i AS head) AS pair
        CROSS JOIN LATERAL (SELECT substr(base->>'path', length(prefix || 'base-') + 1) AS suffix) AS name
        HAVING bool_and((suffix ~ '${group.source}' AND base->>'path' = prefix || 'base-' || suffix
          AND head->>'path' = prefix || 'candidate-' || suffix) IS TRUE)
      )
  ) ELSE (${standard}) END`;
}
