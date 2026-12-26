import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { posix } from 'node:path';

const text = value => typeof value === 'string' && Boolean(value.trim());
const sha = /^[0-9a-f]{40}$/;
const failed = new Set(['FAIL','FAILED','FAILURE','ERROR']);

const legacyRunFailure = 'CODING_MERGE_INDEPENDENT_RUN_FAILED';
const receiptKeys = ['code','exit_code','repo','pr','head','base','development_run_id','run_id',
  'criteria_sha256','authority_digest','retry'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function headedTask(task) {
  const {payload} = task;
  return task.task_type === 'dev' && task.executor_kind === 'headed-session'
    && payload.work_kind === 'coding_mutation' && payload.headed_manual === 'true'
    && payload.current_run_id == null && (payload.mode == null || payload.mode === 'headed')
    && typeof payload.routing_receipt_id === 'string' && uuid.test(payload.routing_receipt_id);
}

function headedCecelia(task) {
  return headedTask(task) && task.payload.repo === 'cecelia' && task.result.ship_candidate.repo === 'perfectuser21/cecelia';
}

const headedTaskSql = `tasks.task_type = 'dev' AND to_jsonb(tasks)->>'executor_kind' = 'headed-session'
    AND tasks.payload @> '{"work_kind":"coding_mutation","headed_manual":"true"}'::jsonb
    AND coalesce(tasks.payload->'current_run_id','null'::jsonb) = 'null'::jsonb
    AND coalesce(tasks.payload->>'mode','headed') = 'headed'
    AND tasks.payload->>'routing_receipt_id' ~ '${uuid.source}'`;
const headedCeceliaSql = `${headedTaskSql} AND tasks.payload->>'repo' = 'cecelia' AND candidate->>'repo' = 'perfectuser21/cecelia'`;

// 按旧调度器的原始参数核对历史记录。退出 1 未区分进程异常与判定失败。
function matchesPreviousRun(task, acceptance, prior) {
  const {result:{ship_candidate:c}} = task;
  if (!headedCecelia(task)
    || prior.exit_code !== 1 || prior.development_run_id !== null || prior.base === prior.head
    || typeof prior.base !== 'string' || !sha.test(prior.base) || typeof prior.run_id !== 'string' || !uuid.test(prior.run_id)
    || Object.keys(prior).some(key => !receiptKeys.includes(key))
    || prior.criteria_sha256 !== digest(acceptance)) return false;
  const seed = [task.id, null, c.actor, prior.repo, prior.pr, prior.base, prior.head];
  if (prior.authority_digest !== undefined) {
    if (typeof prior.authority_digest !== 'string' || !/^[a-f0-9]{64}$/.test(prior.authority_digest)) return false;
    seed.push(prior.authority_digest);
  }
  seed.push(prior.criteria_sha256);
  if (prior.retry !== null) {
    if (typeof prior.retry !== 'string' || !/^[1-9][0-9]{0,19}$/.test(prior.retry)) return false;
    seed.push(prior.retry);
  }
  return prior.run_id.replaceAll('-', '') === digest(seed).slice(0,32);
}

function recoverySql({acceptance, arrayElements, arrayEvery, rows, independent, trimWhitespaceSql}) {
  // 逐项序列化，保留判据文本里的空格、逗号和转义，与 JSON.stringify 一致。
  const hash = value => `encode(sha256(convert_to(${value},'UTF8')),'hex')`;
  const criteria = `(SELECT '[' || string_agg(v::text,',' ORDER BY n) || ']'
    FROM ${arrayElements(acceptance)} WITH ORDINALITY AS a(v,n))`;
  const seed = `'[' || concat_ws(',',to_jsonb(tasks.id)::text,'null',(candidate->'actor')::text,
    (f->'repo')::text,(f->'pr')::text,(f->'base')::text,(f->'head')::text,(f->'authority_digest')::text,
    (f->'criteria_sha256')::text,nullif(f->'retry','null'::jsonb)::text) || ']'`;
  return `EXISTS (SELECT 1 FROM (SELECT tasks.result->'coding_pathway_qa_failure' AS f) receipt
    WHERE ${headedCeceliaSql}
    AND f->>'code' = '${legacyRunFailure}' AND f->'exit_code' = '1'::jsonb
    AND f->'development_run_id' = 'null'::jsonb AND f->'repo' = candidate->'repo' AND f->'pr' = candidate->'pr_number'
    AND f->'head' <> candidate->'head_sha' AND f->'head' <> f->'base'
    AND jsonb_typeof(f->'base') = 'string' AND f->>'base' ~ '${sha.source}'
    AND jsonb_typeof(f->'head') = 'string' AND f->>'head' ~ '${sha.source}'
    AND CASE WHEN jsonb_typeof(f) = 'object' THEN f - ARRAY[${receiptKeys.map(k => `'${k}'`).join(',')}] = '{}'::jsonb ELSE FALSE END
    AND (NOT (f ? 'authority_digest') OR (jsonb_typeof(f->'authority_digest') = 'string' AND f->>'authority_digest' ~ '^[a-f0-9]{64}$'))
    AND (f->'retry' = 'null'::jsonb OR (jsonb_typeof(f->'retry') = 'string' AND f->>'retry' ~ '^[1-9][0-9]{0,19}$'))
    AND f->>'criteria_sha256' = ${hash(criteria)}
    AND f->>'run_id' ~ '${uuid.source}' AND replace(f->>'run_id','-','') = left(${hash(seed)},32)
    AND NOT EXISTS (SELECT 1 FROM ${rows} AS item(value)
      WHERE upper(btrim(item.value->>'result',${trimWhitespaceSql})) IN ('FAIL','FAILED','FAILURE','ERROR')
        OR ((${independent}) AND NOT (item.value ? 'base_sha')))
    AND (SELECT count(DISTINCT item.value->>'base_sha') FROM ${rows} AS item(value) WHERE ${independent}) = 1
    AND ${arrayEvery(acceptance, `EXISTS (SELECT 1 FROM ${rows} AS report(value)
      WHERE report.value ? 'verifier' AND report.value->'sha256' = candidate->'dod_evidence'->(item.value#>>'{}'))`)})`;
}

export function hasReportLinks(candidate) {
  return Object.hasOwn(candidate ?? {}, 'dod_report_link') || Object.hasOwn(candidate ?? {}, 'dod_report_links');
}

function independentReport(item) {
  return item && (Object.hasOwn(item, 'verifier') || Object.hasOwn(item, 'head_sha'));
}

function validReportLinks(task, acceptance) {
  const {payload, result:{ship_candidate:c}} = task;
  const single = Object.hasOwn(c,'dod_report_link');
  const links = single ? [c.dod_report_link] : c.dod_report_links;
  const reports = c.evidence.filter(independentReport);
  if (single) {
    if (!headedCecelia(task) || Object.hasOwn(c,'dod_report_links') || reports.length !== 1) return false;
  } else if (!headedTask(task) || !text(payload.repo)
    || ![payload.base_repo, payload.repo, 'perfectuser21/' + payload.repo].includes(c.repo)) return false;
  if (!Array.isArray(links) || !links.length || new Set(links.map(link => link?.criterion)).size !== links.length
    || reports.some(report => !Object.hasOwn(report,'base_sha') || report.base_sha !== reports[0].base_sha)) return false;
  const direct = new Set(Object.values(c.dod_evidence));
  const matches = (link, report) => isDeepStrictEqual(link, {
    criterion:link.criterion, original_sha256:c.dod_evidence[link.criterion],
    report_sha256:report.sha256, verifier:report.verifier, head_sha:report.head_sha, base_sha:report.base_sha,
  });
  return links.every(link => acceptance.includes(link?.criterion) && Object.hasOwn(c.dod_evidence,link.criterion)
    && !direct.has(link.report_sha256) && reports.some(report => matches(link, report)))
    && reports.every(report => direct.has(report.sha256) || links.some(link => matches(link, report)));
}

const linkFieldsSql = "candidate ?| ARRAY['dod_report_link','dod_report_links']";
const linksSql = `CASE WHEN candidate ? 'dod_report_link' THEN jsonb_build_array(candidate->'dod_report_link')
  ELSE candidate->'dod_report_links' END`;

function reportLinksSql(rows, independent, trimWhitespaceSql, arrayElements, arrayEvery) {
  return `(CASE WHEN candidate ? 'dod_report_link' THEN ${headedCeceliaSql}
      AND NOT (candidate ? 'dod_report_links')
      AND (SELECT count(*) FROM ${rows} AS item(value) WHERE ${independent}) = 1
    ELSE ${headedTaskSql} AND jsonb_typeof(tasks.payload->'repo') = 'string'
      AND candidate->>'repo' IN (tasks.payload->>'base_repo',tasks.payload->>'repo','perfectuser21/' || (tasks.payload->>'repo')) END
    AND NOT EXISTS (SELECT 1 FROM ${rows} AS item(value)
      WHERE upper(btrim(item.value->>'result',${trimWhitespaceSql})) IN ('FAIL','FAILED','FAILURE','ERROR')
        OR ((${independent}) AND NOT (item.value ? 'base_sha')))
    AND (SELECT count(DISTINCT item.value->>'base_sha') FROM ${rows} AS item(value) WHERE ${independent}) = 1
    AND NOT EXISTS (SELECT 1 FROM ${arrayElements(linksSql)} AS link(value)
      GROUP BY link.value->'criterion' HAVING count(*) > 1)
    AND ${arrayEvery(linksSql, `EXISTS (SELECT 1 FROM ${rows} AS report(value)
      WHERE report.value ? 'verifier'
      AND NOT EXISTS (SELECT 1 FROM jsonb_each(${bindingsSql}) binding WHERE binding.value = report.value->'sha256')
      AND EXISTS (SELECT 1 FROM jsonb_each(${bindingsSql}) binding
        WHERE item.value = jsonb_build_object('criterion',binding.key,'original_sha256',binding.value,
          'report_sha256',report.value->'sha256','verifier',report.value->'verifier',
          'head_sha',report.value->'head_sha','base_sha',report.value->'base_sha')))`)})`;
}

const bindingsSql = `CASE WHEN jsonb_typeof(candidate->'dod_evidence') = 'object'
  THEN candidate->'dod_evidence' ELSE '{}'::jsonb END`;

const manifestScope = {
  work_kind:'coding_mutation', executor:'codex', orchestrator:'codex-bridge',
  director_request:true, repo:'cecelia', base_repo:'perfectuser21/cecelia',
};
const manifestRunId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const reportGroup = /^[A-Za-z0-9_-]+[.]log$/;
const unsafeReportPath = /[\\\r\n]|\/[.]{1,2}\/|\/\//;
const manifestIdentity = ['task_id','head_sha','actor','pr_url'];
const stageIdentity = [...manifestIdentity, 'playbook', 'source_revision'];

function requiresFrozenManifestCheck(task) {
  const {ship_candidate:c, coding_pathway_verification:proof} = task.result;
  const meta = c.evidence[0]?.path;
  if (task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || !Object.entries(manifestScope).every(([key, value]) => task.payload[key] === value)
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
    || !manifestIdentity.every(key => stage[key] === c[key])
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

function validFrozenManifest(task, selection) {
  const {ship_candidate:c, coding_pathway_verification:proof} = task.result;
  const files = c.evidence, meta = files[0], manifest = files.at(-1);
  const pairs = (files.length - 2) / 2;
  if (!Number.isInteger(pairs) || pairs < 1 || typeof c.current_run_id !== 'string' || !manifestRunId.test(c.current_run_id)
    || !manifestIdentity.every(key => typeof proof[key] === 'string' && proof[key] === c[key])
    || proof.playbook !== selection.playbook || proof.source_revision !== selection.source_revision
    || proof.evidence.length !== selection.acceptance.length) return false;

  const paths = new Map(), hashes = new Set();
  for (const file of files) {
    if (typeof file?.path !== 'string' || unsafeReportPath.test(file.path) || paths.has(file.path) || hashes.has(file.sha256)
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
    if (!reportGroup.test(suffix) || base.path !== prefix + 'base-' + suffix
      || candidate.path !== prefix + 'candidate-' + suffix) return false;
    append(base);
    append(candidate);
  }
  append(meta);
  return hash.digest('hex') === manifest.sha256;
}

function frozenManifestSql({rows, acceptance, arrayElements, arrayEvery, standard}) {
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
    AND tasks.payload @> '${JSON.stringify(manifestScope)}'::jsonb AND verification->>'verdict' = 'pass'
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
        AND ${manifestIdentity.map(key => `stage_verification->'${key}' = candidate->'${key}'`).join(' AND ')}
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
        AND bool_and((doc->>'path' !~ '${unsafeReportPath.source}' AND doc->>'sha256' ~ '^[0-9a-f]{64}$'
          AND jsonb_typeof(doc->'base_sha') = 'string' AND doc->'base_sha' = candidate#>'{evidence,0,base_sha}'
          AND jsonb_typeof(doc->'verifier') = 'string' AND doc->'verifier' = candidate#>'{evidence,0,verifier}'
          AND doc->'head_sha' = candidate->'head_sha') IS TRUE)
    )
    SELECT 1 FROM bundle
    WHERE candidate->>'current_run_id' ~ '${manifestRunId.source}'
      AND ${manifestIdentity.map(key => `verification->'${key}' = candidate->'${key}'`).join(' AND ')}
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
        HAVING bool_and((suffix ~ '${reportGroup.source}' AND base->>'path' = prefix || 'base-' || suffix
          AND head->>'path' = prefix || 'candidate-' || suffix) IS TRUE)
      )
  ) ELSE (${standard}) END`;
}

export function requiresDirectorRead(task) {
  return Boolean(task.payload?.director_request) || task.payload?.director_read_policy != null;
}

export function usesShippingEvidence(result) {
  return Object.hasOwn(result?.ship_candidate ?? {}, 'dod_evidence');
}

export function baselineReportError(candidate, selection) {
  const { evidence, dod_evidence } = candidate;
  if (hasReportLinks(candidate) || !Array.isArray(evidence)) return null;
  const direct = new Set();
  for (const key of selection?.acceptance ?? []) {
    if (Object.hasOwn(dod_evidence ?? {}, key)) direct.add(dod_evidence[key]);
  }
  const reports = evidence.filter(item => independentReport(item)
    && Object.hasOwn(item, 'base_sha') && !direct.has(item.sha256));
  if (!reports.length) return null;
  const paths = reports.map(item => text(item.path) ? item.path : text(item.sha256) ? item.sha256 : '未知报告');
  return { code: 'SHIP_REPORT_UNLINKED', error: `独立基线报告未关联已冻结的验收项：${paths.join('、')}` };
}

export function shippingAssessment(task, selection) {
  const {result, payload} = task;
  const c = result?.ship_candidate;
  if (!selection || !usesShippingEvidence(result) || c.schema_version !== 1 || c.stage !== 'candidate'
    || c.pr_state !== 'OPEN' || c.merged !== false || !task.id || task.id !== c.task_id
    || c.actor !== selection.actor || !(task.claimed_by === c.actor
      || (task.claimed_by == null && (task.status === 'completed'
        || (task.status === 'failed' && payload?.error_details?.type === 'orphan_detected'))))
    || !/^[\w.-]+\/[\w.-]+$/.test(c.repo ?? '') || !Number.isSafeInteger(c.pr_number) || c.pr_number < 1
    || c.pr_url !== `https://github.com/${c.repo}/pull/${c.pr_number}`
    || (payload?.base_repo != null && payload.base_repo !== c.repo)
    || (payload?.repo != null && ![c.repo,c.repo.split('/')[1]].includes(payload.repo))
    || (c.current_run_id ?? null) !== (payload?.current_run_id ?? null)
    || !sha.test(c.head_sha ?? '') || !sha.test(payload?.base_sha ?? '') || c.head_sha === payload.base_sha
    || !Array.isArray(c.evidence) || !c.evidence.length || !c.dod_evidence
    || typeof c.dod_evidence !== 'object' || Array.isArray(c.dod_evidence)) return null;

  const linked = hasReportLinks(c);
  if (linked) {
    if (!validReportLinks(task, selection.acceptance)) return null;
  } else if (requiresFrozenManifestCheck(task)) {
    if (!validFrozenManifest(task, selection)) return null;
  } else if (baselineReportError(c, selection)) return null;
  let verifier = null, base = payload.base_sha;
  const local = new Set(), failures = new Set();
  for (const item of c.evidence) {
    if (!text(item?.path) || !text(item.command) || !text(item.result)
      || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(item.sha256)) return null;
    const hash = item.sha256.toLowerCase(), verdict = item.result.trim().toUpperCase();
    if (posix.isAbsolute(item.path)) local.add(hash);
    if (failed.has(verdict)) failures.add(hash);
    if (!independentReport(item)) continue;
    if (!text(item.verifier) || item.verifier.trim() === c.actor.trim() || item.head_sha !== c.head_sha
      || !posix.isAbsolute(item.path) || !['PASS','PASS+NOTES'].includes(verdict)) return null;
    if (Object.hasOwn(item,'base_sha')) {
      if (typeof item.base_sha !== 'string' || !sha.test(item.base_sha) || item.base_sha === c.head_sha) return null;
      base = item.base_sha;
    }
    verifier ??= item.verifier;
  }
  let previous_failure;
  if (Object.hasOwn(result,'coding_pathway_qa_failure')) {
    const prior = result.coding_pathway_qa_failure;
    if (prior?.repo !== c.repo || prior.pr !== c.pr_number || typeof prior.head !== 'string'
      || !sha.test(prior.head) || prior.head === c.head_sha) return null;
    if (prior.code === legacyRunFailure) {
      const reports = c.evidence.filter(item => Object.hasOwn(item,'verifier'));
      if (!matchesPreviousRun(task, selection.acceptance, prior) || failures.size
        || reports.some(item => item.base_sha !== base)
        || !selection.acceptance.every(key => reports.some(item => item.sha256 === c.dod_evidence[key]))) return null;
      previous_failure = {run_id:prior.run_id, head:prior.head, exit_code:prior.exit_code, reason:'unknown'};
    } else if (prior.code !== 'CODING_MERGE_INDEPENDENT_CASE_MISSING' || prior.exit_code !== 78) return null;
  }
  if (['workspace_protected_delivery_failure','toonflow_post_merge_qa_failure']
    .some(key => Object.hasOwn(result,key)) || failed.has(result.independent_e2e?.verdict)) return null;
  for (const [criterion, hash] of Object.entries(c.dod_evidence)) {
    if (!selection.acceptance.includes(criterion) || typeof hash !== 'string' || !local.has(hash.toLowerCase())) return null;
  }
  const pending_criteria = selection.acceptance.filter(key =>
    !Object.hasOwn(c.dod_evidence, key) || failures.has(c.dod_evidence[key].toLowerCase()));
  if (linked && (failures.size || pending_criteria.length)) return null;
  return {verifier, head_sha:c.head_sha, base, pending_criteria, ...(previous_failure && {previous_failure})};
}

export function preservesShippingEvidence(previous, candidate) {
  const linked = hasReportLinks(candidate);
  if (!usesShippingEvidence(previous)) return !linked;
  const old = previous.ship_candidate;
  if (!candidate || candidate.task_id !== old.task_id || candidate.repo !== old.repo || candidate.actor !== old.actor) return false;
  if (candidate.head_sha !== old.head_sha) return !linked;
  if (Object.hasOwn(old,'dod_report_link')) return isDeepStrictEqual(candidate,old);
  if (Object.hasOwn(old,'dod_report_links') || Object.hasOwn(candidate,'dod_report_links')) {
    const prior = Object.hasOwn(old,'dod_report_links') ? old.dod_report_links : [];
    const next = candidate.dod_report_links;
    return Array.isArray(prior) && Array.isArray(next) && isDeepStrictEqual(next.slice(0,prior.length),prior)
      && isDeepStrictEqual(candidate,{...old,dod_report_links:next});
  }
  if (linked) return isDeepStrictEqual(candidate,{...old,dod_report_link:candidate.dod_report_link});
  return candidate.pr_url === old.pr_url && Array.isArray(candidate.evidence)
    && old.evidence.every(prior => candidate.evidence.some(item => isDeepStrictEqual(item, prior)))
    && Object.entries(old.dod_evidence).every(([key, value]) => candidate.dod_evidence?.[key] === value);
}

export function shippingSql({releasedEpoch, acceptance, actorSql, arrayElements, arrayEvery, nonblank, trimWhitespaceSql}) {
  const rows = arrayElements("candidate->'evidence'");
  const independent = "item.value ?| ARRAY['verifier','head_sha']";
  const standard = `NOT EXISTS (SELECT 1 FROM ${rows} AS item(value)
    WHERE (${independent}) AND item.value ? 'base_sha'
      AND NOT EXISTS (SELECT 1 FROM jsonb_each(${bindingsSql}) binding WHERE binding.value = item.value->'sha256')
      AND NOT EXISTS (SELECT 1 FROM ${arrayElements(linksSql)} AS link(value)
        WHERE link.value->'report_sha256' = item.value->'sha256' AND link.value->'verifier' = item.value->'verifier'))`;
  return `candidate->>'task_id' = tasks.id::text AND candidate->>'stage' = 'candidate'
    AND candidate->'schema_version' = '1'::jsonb AND candidate->>'pr_state' = 'OPEN'
    AND candidate->'merged' = 'false'::jsonb AND candidate->'actor' = ${actorSql}
    AND (candidate->>'actor' = tasks.claimed_by
      ${releasedEpoch ? `OR (tasks.status='queued' AND tasks.claimed_by IS NULL AND tasks.claimed_at IS NULL
        AND EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=tasks.id AND l.claimer=candidate->>'actor'
          AND l.claimed_at=${releasedEpoch}::timestamptz AND l.source='claim'
          AND l.lease_until<=l.released_at AND l.release_reason='expired_requeued'))` : ''}
      OR (tasks.claimed_by IS NULL
      AND tasks.status = 'failed' AND tasks.payload#>>'{error_details,type}' = 'orphan_detected'))
    AND candidate->>'current_run_id' IS NOT DISTINCT FROM tasks.payload->>'current_run_id'
    AND candidate->>'repo' = coalesce(tasks.payload->>'base_repo',candidate->>'repo')
    AND (tasks.payload->>'repo' IS NULL OR tasks.payload->>'repo' IN (candidate->>'repo',split_part(candidate->>'repo','/',2)))
    AND candidate->>'pr_url' = concat('https://github.com/',candidate->>'repo','/pull/',candidate->>'pr_number')
    AND jsonb_typeof(candidate->'pr_number') = 'number' AND candidate->>'pr_number' ~ '^[1-9][0-9]*$'
    AND candidate->>'head_sha' ~ '^[a-f0-9]{40}$' AND tasks.payload->>'base_sha' ~ '^[a-f0-9]{40}$'
    AND candidate->>'head_sha' <> tasks.payload->>'base_sha'
    AND (NOT (tasks.result ? 'coding_pathway_qa_failure') OR (
      tasks.result#>>'{coding_pathway_qa_failure,code}' = 'CODING_MERGE_INDEPENDENT_CASE_MISSING'
      AND tasks.result#>'{coding_pathway_qa_failure,exit_code}' = '78'::jsonb
      AND tasks.result#>'{coding_pathway_qa_failure,repo}' = candidate->'repo'
      AND tasks.result#>'{coding_pathway_qa_failure,pr}' = candidate->'pr_number'
      AND jsonb_typeof(tasks.result#>'{coding_pathway_qa_failure,head}') = 'string'
      AND tasks.result#>>'{coding_pathway_qa_failure,head}' ~ '^[a-f0-9]{40}$'
      AND tasks.result#>>'{coding_pathway_qa_failure,head}' <> candidate->>'head_sha')
      OR ${recoverySql({acceptance, arrayElements, arrayEvery, rows, independent, trimWhitespaceSql})})
    AND NOT (tasks.result ?| ARRAY['workspace_protected_delivery_failure','toonflow_post_merge_qa_failure'])
    AND coalesce(tasks.result#>>'{independent_e2e,verdict}','') NOT IN ('FAIL','FAILED','FAILURE','ERROR')
    AND terminal->'schema_version' = '1'::jsonb AND terminal->>'pr_state' = 'MERGED'
    AND jsonb_typeof(terminal->'merge_sha') = 'string' AND terminal->>'merge_sha' ~ '^[a-f0-9]{40}$'
    AND terminal->'pending_criteria' = '[]'::jsonb
    AND ${terminalIdentity.map(key => `terminal->'${key}' = candidate->'${key}'`).join(' AND ')}
    AND (NOT (${linkFieldsSql}) OR ${reportLinksSql(rows, independent, trimWhitespaceSql, arrayElements, arrayEvery)})
    AND ${frozenManifestSql({rows, acceptance, arrayElements, arrayEvery, standard})}
    AND EXISTS (SELECT 1 FROM ${rows} AS item(value) WHERE ${independent})
    AND ${arrayEvery("candidate->'evidence'", `
      ${nonblank("item.value->'path'")} AND ${nonblank("item.value->'command'")} AND ${nonblank("item.value->'result'")}
      AND jsonb_typeof(item.value->'sha256') = 'string' AND item.value->>'sha256' ~* '^[0-9a-f]{64}$'
      AND (NOT (${independent}) OR (
        ${nonblank("item.value->'verifier'")} AND btrim(item.value->>'verifier',${trimWhitespaceSql}) <> btrim(candidate->>'actor',${trimWhitespaceSql})
        AND item.value->>'head_sha' = candidate->>'head_sha' AND item.value->>'path' LIKE '/%'
        AND (NOT (item.value ? 'base_sha') OR (
          jsonb_typeof(item.value->'base_sha') = 'string' AND item.value->>'base_sha' ~ '^[0-9a-f]{40}$'
          AND item.value->>'base_sha' <> candidate->>'head_sha'))
        AND upper(btrim(item.value->>'result',${trimWhitespaceSql})) IN ('PASS','PASS+NOTES')))`)}
    AND jsonb_typeof(candidate->'dod_evidence') = 'object'
    AND NOT EXISTS (SELECT 1 FROM jsonb_each(${bindingsSql}) AS binding
      WHERE NOT (${acceptance} ? binding.key) OR jsonb_typeof(binding.value) <> 'string')
    AND ${arrayEvery(acceptance, `EXISTS (SELECT 1 FROM ${rows} AS artifact(value)
       WHERE artifact.value->>'path' LIKE '/%' AND lower(artifact.value->>'sha256') = lower(candidate->'dod_evidence'->>(item.value#>>'{}')))
       AND NOT EXISTS (SELECT 1 FROM ${rows} AS artifact(value)
       WHERE upper(btrim(artifact.value->>'result',${trimWhitespaceSql})) IN ('FAIL','FAILED','FAILURE','ERROR')
       AND lower(artifact.value->>'sha256') = lower(candidate->'dod_evidence'->>(item.value#>>'{}')))`)}`;
}

export function historicalIndependentSql({toonflowScope, nonblank, revision, digest, acceptance, arrayElements, arrayEvery}) {
  const baseSql = `CASE WHEN tasks.task_type = 'dev' AND qa->>'repo' IN ('perfectuser21/cecelia','perfectuser21/zenithjoy-workspace')
    THEN coalesce(tasks.result#>>'{qa_stage_seal,base}',qa#>>'{comparisons,0,base,revision}',qa#>>'{base,revision}',qa->>'base')
    ELSE tasks.payload->>'base_sha' END`;
  return `(
    (tasks.payload->'registered_coding' IS DISTINCT FROM 'true'::jsonb
     AND tasks.payload->'map_scope' IS DISTINCT FROM ${toonflowScope}
     AND ((verification->>'pr_url' IS NULL AND verification->>'head_sha' IS NULL)
       OR (tasks.payload->>'work_kind' IS DISTINCT FROM 'coding_mutation' AND tasks.payload->>'base_sha' IS NULL)))
    OR (NOT (tasks.result ? 'coding_pathway_qa_failure')
      AND qa->>'task_id' = tasks.id::text AND qa->>'repo' = candidate->>'repo'
      AND qa->>'repo' = coalesce(tasks.payload->>'base_repo',candidate->>'repo')
      AND qa->'pr' = candidate->'pr_number'
      AND candidate->>'pr_url' = concat('https://github.com/',qa->>'repo','/pull/',qa->>'pr')
      AND qa->>'playbook' = verification->>'playbook' AND qa->>'source_revision' = verification->>'source_revision'
      AND qa->>'verdict' IN ('PASS','PASS+NOTES')
      AND qa->>'development_actor' = candidate->>'actor'
      AND qa->>'development_run_id' IS NOT DISTINCT FROM tasks.payload->>'current_run_id'
      AND qa->>'qa_run_id' IS DISTINCT FROM tasks.payload->>'current_run_id'
      AND ${nonblank("qa->'qa_run_id'")}
      AND coalesce(qa->>'qa_actor',qa->>'actor') <> candidate->>'actor'
      AND CASE qa->>'schema_version'
        WHEN 'poteto-independent-e2e/v1' THEN qa->>'head' = candidate->>'head_sha'
          AND qa->>'base' = ${baseSql} AND (qa->>'base') ~ '${revision.source}'
          AND qa#>>'{codex,head,verdict}' = qa->>'verdict'
          AND ${acceptance} = (SELECT jsonb_agg(row.value->'criterion' ORDER BY row.ordinal)
            FROM ${arrayElements("qa->'evidence'")} WITH ORDINALITY AS row(value, ordinal))
          AND ${arrayEvery("qa->'evidence'", `(item.value->>'pending' = 'after_merge' OR (
            (item.value->>'input_sha256') ~ '${digest.source}' AND (item.value#>>'{head,sha256}') ~ '${digest.source}'
            AND (item.value#>>'{base,sha256}') ~ '${digest.source}'))`)}
        WHEN 'poteto-direct-cli-e2e/v1' THEN ${arrayEvery("coalesce(qa->'comparisons',jsonb_build_array(qa))",
          `item.value#>>'{head,revision}' = candidate->>'head_sha' AND item.value#>>'{base,revision}' = ${baseSql} AND item.value#>'{head,code}' = '0'::jsonb
            AND item.value#>>'{base,input_sha256}' = item.value#>>'{head,input_sha256}'
            AND (item.value#>>'{base,output_sha256}') ~ '${digest.source}'
            AND (item.value#>>'{head,output_sha256}') ~ '${digest.source}'`)}
          AND ${arrayEvery("qa->'checks'", "item.value->'passed' = 'true'::jsonb")}
        ELSE FALSE END)
  )`;
}

const terminalIdentity = ['task_id', 'repo', 'actor', 'pr_number', 'pr_url', 'head_sha'];

export function shippingTerminalIdentityMatches(result, terminal) {
  const candidate = result.ship_candidate;
  if (!terminal || terminal.schema_version !== 1 || terminal.pr_state !== 'MERGED'
    || typeof terminal.merge_sha !== 'string' || !sha.test(terminal.merge_sha ?? '')) return false;
  return terminalIdentity.every(key => terminal[key] === candidate?.[key]);
}

export function shippingTerminalMatches(result, terminal = result.ship_terminal) {
  return shippingTerminalIdentityMatches(result, terminal)
    && Array.isArray(terminal.pending_criteria) && terminal.pending_criteria.length === 0;
}
