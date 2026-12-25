import { isDeepStrictEqual as equal } from 'node:util';
import { listWorkflows, readActivity } from '../lib/workflow-read-service.js';
import { definitionDigest, uuid } from '../workflow-authoring/contracts.js';
import { loadInsightWindow, summarizeRunInsights } from '../workflow-foundation/run-insights.js';

const leadgenTenantId = '8d760098-abb7-43d5-ae95-dad7936e657f';
const limit = 10;

async function readLedger(pool, target) {
  const {rows} = await pool.query(`
    WITH eligible AS NOT MATERIALIZED (
      SELECT r.run_id,r.task_id,b.release_id,r.ended_at,r.status,b.workflow_definition_version_id,
        round(extract(epoch FROM r.ended_at-r.started_at)*1000)::float8 AS duration_ms,
        r.result->'run_report' AS report,r.result->'agent_sessions' AS sessions
      FROM run_definition_bindings b
      JOIN task_runs r ON r.id=b.task_run_id AND r.run_id=b.run_id
      JOIN tasks t ON t.id=r.task_id
      JOIN release_versions v ON v.id=b.release_id
      WHERE b.workflow_id=$1 AND b.source_kind='internal' AND b.actor='commander-foundation'
        AND t.tenant_id=$4 AND t.payload->>'source' IS DISTINCT FROM 'foundation_run_review'
        AND r.context->>'source'='commander-foundation' AND r.ended_at IS NOT NULL
        AND r.status IN ('success','failed','timeout','cancelled')
    )
    SELECT e.* FROM eligible e JOIN eligible anchor ON anchor.run_id=$2
      AND (e.ended_at,e.run_id)<=(anchor.ended_at,anchor.run_id)
    ORDER BY e.ended_at DESC,e.run_id DESC LIMIT $3`,[target.workflow_id,target.through_run_id,limit,leadgenTenantId]);
  return rows;
}

function replay(reader, rows) {
  if (reader === 'reflect') return {recommendations:summarizeRunInsights(rows).recommendations};
  if (rows.length < 2) return null;
  const seen = new Set(), repeated = new Set();
  let baseline_alerts = 0, candidate_alerts = 0;
  for (const row of rows.toReversed()) {
    const summary = summarizeRunInsights([row]);
    const review = row.report?.review;
    if (summary.coverage.review_runs !== 1
      || summary.issues.reduce((sum,i)=>sum+i.count,0) !== review.issues.length) return null;
    const keys = summary.issues.map(i=>JSON.stringify([i.activity_id,i.category]));
    if (keys.length) baseline_alerts++;
    const recurrences = keys.filter(key=>seen.has(key));
    if (recurrences.length) candidate_alerts++;
    for (const key of recurrences) repeated.add(key);
    for (const key of keys) seen.add(key);
  }
  if (reader === 'correct') return {repeated_issues:[...repeated].sort()};
  return {baseline_alerts,candidate_alerts};
}

async function reviewWindow(pool,reader,target,independent) {
  const rows = independent ? await readLedger(pool,target)
    : (await loadInsightWindow(pool,{tenantId:leadgenTenantId,workflowId:target.workflow_id,
      throughRunId:target.through_run_id,limit}))?.slice(0,limit);
  if (!rows?.length || rows[0].run_id !== target.through_run_id) return null;
  for (const {run_id,task_id,release_id,workflow_definition_version_id,report} of rows) {
    if (!report || !report.review || !task_id || !release_id || !workflow_definition_version_id) return null;
    if (report.schema_version !== 1 || report.workflow_id !== target.workflow_id
      || report.run_id !== run_id || report.review.run_id !== run_id
      || report.task_id !== task_id || report.review.task_id !== task_id
      || report.workflow_definition_version_id !== workflow_definition_version_id
      || report.release_id !== release_id) return {anomaly:true};
  }
  const result = replay(reader,rows);
  if (!result) return null;
  return {
    output:{...target,sample_size:rows.length,human_review_required:true,applied:false,...result},
    sample:definitionDigest(rows.map(({report,status,duration_ms,sessions})=>({report,status,duration_ms,sessions}))),
  };
}

const readers = new Set(['workflow','activity','verification','reflect','correct','eval']);

export function isReader(name) {
  return readers.has(name);
}

function validate(reader, args) {
  if (!isReader(reader)) throw Error('未知只读执行器');
  const activity = reader === 'activity' || (reader === 'verification' && Object.hasOwn(args,'activity_id'));
  const id = activity ? 'activity_id' : 'workflow_id';
  const fields = [id];
  if (reader === 'verification') {
    fields.push('key','active');
    if (!activity) fields.push('activity_count');
  } else if (!activity && reader !== 'workflow') {
    fields.push('through_run_id');
    uuid(args.through_run_id,'through_run_id');
  }
  uuid(args[id],id);
  if (!equal(fields.sort(),Object.keys(args).sort())) throw Error('读取目标不匹配');
}

async function catalog(pool,args) {
  if (args.activity_id) {
    const a = await readActivity(pool,args.activity_id);
    return a && {activity_id:a.id,key:a.activity_key,active:a.status==='active'};
  }
  const [w] = await listWorkflows(pool,{id:args.workflow_id});
  return w && {workflow_id:w.id,key:w.key,active:w.status==='active',activity_count:w.activity_count};
}

async function observe(pool,args) {
  const result = args.activity_id
    ? await pool.query("SELECT id AS activity_id,activity_key AS key,status='active' AS active FROM activities WHERE id=$1",[args.activity_id])
    : await pool.query(`SELECT w.id AS workflow_id,w.key,w.status='active' AS active,
        count(r.id)::int AS activity_count FROM workflows w
      LEFT JOIN workflow_activity_refs r ON r.workflow_id=w.id AND r.active
      WHERE w.id=$1 GROUP BY w.id`,[args.workflow_id]);
  return result.rows[0];
}

async function read(pool,reader,args,independent) {
  if (args.through_run_id) return reviewWindow(pool,reader,args,independent);
  const verify = reader === 'verification';
  const record = await (independent !== verify ? observe : catalog)(pool,args);
  if (!record) return null;
  if (!verify) return {output:record};
  if (!equal(record,args)) return {anomaly:true,record};
  const id = args.activity_id ? 'activity_id' : 'workflow_id';
  return {output:{[id]:record[id],verified:true}};
}

export function createReaders(pool,{runId,workflowId,versionId}) {
  const targets = new Map();
  function reference(a,phase,args,result) {
    const hash = definitionDigest({workflowId,versionId,args,result});
    const target = [args.workflow_id ?? args.activity_id,args.through_run_id].filter(Boolean).join('/');
    return `${runId}/${a.key}/${phase}/${a.reader}/${target}/${hash}`;
  }

  async function execute(a,args) {
    if (a.action !== 'read' || targets.has(a.key)) throw Error('拒绝未授权或重复操作');
    validate(a.reader,args);
    const target = structuredClone(args);
    targets.set(a.key,{reader:a.reader,target});
    const delivery = await read(pool,a.reader,target,false);
    if (!delivery) return null;
    targets.get(a.key).sample = delivery.sample;
    const ref = reference(a,'execute',target,delivery);
    return delivery.anomaly ? {anomaly:true,ref} : {output:delivery.output,ref};
  }

  async function verify(a,phase,value) {
    if (a.action !== 'read') return {status:'FAIL',ref:`${runId}/${a.key}/denied/${a.action}`};
    if (phase === 'before') {
      validate(a.reader,value);
      const record = await observe(pool,value);
      const history = value.through_run_id ? await reviewWindow(pool,a.reader,value,true) : undefined;
      const valid = record?.active && !history?.anomaly && (a.reader !== 'verification' || equal(record,value));
      const status = !record || history === null ? 'UNKNOWN' : valid ? 'PASS' : 'FAIL';
      return {status,ref:reference(a,phase,value,history ?? record ?? null)};
    }
    const source = targets.get(a.key);
    if (phase !== 'end' || !source || source.reader !== a.reader) return {status:'UNKNOWN'};
    const evidence = await read(pool,a.reader,source.target,true);
    const valid = evidence && !evidence.anomaly && equal(evidence.output,value) && equal(evidence.sample,source.sample);
    return {status:evidence ? (valid ? 'PASS' : 'FAIL') : 'UNKNOWN',ref:reference(a,phase,source.target,evidence)};
  }

  return {execute,verify};
}
