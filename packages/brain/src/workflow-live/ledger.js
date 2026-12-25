import {normalizeSpan, writeSpans} from '../lib/span-ingestion.js';
import {definitionDigest, object, requireCondition, text, uuid} from '../workflow-authoring/contracts.js';
import {foundationTransaction} from '../workflow-foundation/registry.js';
import {admit} from './admission.js';
import {createReaders} from './executors.js';
import {runGraph} from './graph.js';

const protocol = 'workflow-live-v1';
const spanOutcome = {PASS:'pass', SKIP:'skipped', FAIL:'fail', BLOCKED:'fail', UNKNOWN:'unknown'};

function validate(body) {
  object(body,'请求');
  const fields = ['workflow_id','workflow_definition_version_id','request_key','input'];
  requireCondition(Object.keys(body).every(key => fields.includes(key)), '请求含未知字段');
  uuid(body.workflow_id,'工作流');
  uuid(body.workflow_definition_version_id,'工作流版本');
  text(body.request_key,'请求键',128);
  requireCondition(body.request_key.trim() === body.request_key && !body.request_key.includes('\0'), '请求键无效');
  object(body.input,'输入');
  requireCondition(Buffer.byteLength(JSON.stringify(body)) <= 262144, '请求过大',413);
  return {...body,workflow_id:body.workflow_id.toLowerCase(),
    workflow_definition_version_id:body.workflow_definition_version_id.toLowerCase()};
}

export async function readLiveRun(pool,runId) {
  const run = (await pool.query(`SELECT * FROM runs WHERE run_id=$1 AND header_source='owner'
    AND executor_id=$2 AND detail->>'protocol'=$2`,[runId,protocol])).rows[0];
  requireCondition(run,'运行不存在',404);
  const spans = (await pool.query(`SELECT * FROM spans WHERE run_id=$1 AND workflow_id=$2
    AND executor_id=$3 ORDER BY started_at,occurrence_key`,[runId,run.workflow_id,protocol])).rows;
  return {run,spans};
}

async function claim(db,runId,body) {
  const {workflow_id,workflow_definition_version_id,request_key,input} = body;
  const input_sha256 = definitionDigest(input);
  const prior = (await db.query('SELECT * FROM runs WHERE run_id=$1',[runId])).rows[0];
  if (prior) {
    requireCondition(prior.workflow_id === workflow_id && prior.header_source === 'owner'
      && prior.executor_id === protocol && prior.detail?.protocol === protocol
      && prior.trigger_ref === request_key && prior.detail.input_sha256 === input_sha256
      && prior.detail.workflow_definition_version_id === workflow_definition_version_id,
    '运行身份、版本或输入冲突',409);
    return null;
  }
  const plan = await admit(db,body);
  const detail = {protocol,workflow_definition_version_id,input_sha256,formal_release:false};
  const inserted = await db.query(`INSERT INTO runs(run_id,workflow_id,trigger_kind,trigger_ref,
    executor_kind,executor_id,started_at,outcome,detail,header_source)
    VALUES($1,$2,'manual',$3,'code',$4,clock_timestamp(),'running',$5,'owner')
    ON CONFLICT(run_id) DO NOTHING RETURNING id`,[runId,workflow_id,request_key,protocol,detail]);
  requireCondition(inserted.rowCount === 1,'运行身份冲突',409);
  return plan;
}

export async function runLiveWorkflow(pool,request) {
  const body = validate(request);
  const {workflow_id:workflowId,workflow_definition_version_id:versionId,request_key,input} = body;
  const runId = 'live:'+definitionDigest([workflowId,request_key]);
  const plan = await foundationTransaction(pool,runId,db => claim(db,runId,body));
  if (!plan) return readLiveRun(pool,runId);

  const activities = new Map(plan.activities.map(a => [a.key,a]));
  const readers = createReaders(pool,{runId,workflowId,versionId,input});
  const report = await runGraph(plan,{
    ...readers,
    async record(result) {
      const {activity_id,activity_version_id} = activities.get(result.key);
      const span = normalizeSpan({
        run_id:runId,workflow_id:workflowId,activity_id,occurrence_key:result.key,
        executor_kind:'code',executor_id:protocol,outcome:spanOutcome[result.status],
        started_at:result.started_at,ended_at:result.ended_at,
        evidence:{...result,workflow_definition_version_id:versionId,activity_definition_version_id:activity_version_id},
      },0);
      const receipt = await writeSpans(pool,[span]);
      requireCondition(receipt.inserted === 1,'活动回执冲突',409);
    },
  });
  const outcome = report.results.some(r => r.status === 'UNKNOWN') ? 'unknown'
    : spanOutcome[report.verdict] ?? 'fail';
  const updated = await pool.query(`UPDATE runs SET outcome=$2,ended_at=clock_timestamp(),
    updated_at=now(),detail=detail || $3::jsonb
    WHERE run_id=$1 AND outcome='running' AND header_source='owner' AND executor_id=$4`,
  [runId,outcome,{report},protocol]);
  requireCondition(updated.rowCount === 1,'运行结算冲突',409);
  return readLiveRun(pool,runId);
}
