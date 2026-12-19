import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const workflows = ['douyin_video_discovery', 'douyin_video_processing', 'douyin_comment_scoring', 'douyin_lead_outreach'];
const slots = [3, 5, 2, 4];
const businessRoot = 'business-skills/zenithjoy/';
const skillsRoot = 'services/phone-adb-controller/skills/';
const centralRepo = 'perfectuser21/zenithjoy-skills';
const centralRevision = '1e156fc729fa8c0411d63f99d5148bddc5460685';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const parseJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function args() {
  const {values} = parseArgs({options: {
    'worker-root': {type: 'string'},
    'worker-config': {type: 'string'},
    'skills-root': {type: 'string'},
    'skills-revision': {type: 'string', default: centralRevision},
    'output-dir': {type: 'string'},
    help: {type: 'boolean'},
  }});
  if (values.help) {
    process.stdout.write(
      '用法：node tests/regression/foundation-native-skills/run.mjs --worker-root <现役 Worker 的 Git 发行目录> '
      + '--worker-config <本机 Worker 配置> --skills-root <中央仓 Git 工作树> --output-dir <不存在的输出目录> '
      + '[--skills-revision <40 位 Git SHA>]\n'
      + '环境变量 FOUNDATION_E2E_DATABASE_URL 必须指向本机 cecelia_scratch。隔离样本不提供业务资源或外发对象。\n',
    );
    return null;
  }
  for (const required of ['worker-root', 'worker-config', 'skills-root', 'output-dir']) {
    assert(values[required], '缺少 --' + required);
  }
  assert(/^[a-f0-9]{40}$/.test(values['skills-revision']), '需要完整的中央仓提交号');
  return values;
}

function scratchDb() {
  const url = new URL(process.env.FOUNDATION_E2E_DATABASE_URL || 'postgresql://administrator@127.0.0.1/cecelia_scratch');
  assert(['postgres:', 'postgresql:'].includes(url.protocol));
  assert(['127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/cecelia_scratch' &&
    !url.search && !url.hash, '隔离验收只连接本机 cecelia_scratch');
  Object.assign(process.env, {
    DB_HOST: url.hostname.replace(/^\[|\]$/g, ''),
    DB_PORT: url.port || '5432',
    DB_NAME: url.pathname.slice(1),
    DB_USER: decodeURIComponent(url.username),
    DB_PASSWORD: decodeURIComponent(url.password),
  });
  return url.href;
}

function readSkills(root, revision, number, index) {
  const workflowPath = skillsRoot + 'douyin-leadgen-' + number + '/SKILL.md';
  const indexPath = path.posix.join(path.posix.dirname(workflowPath), 'references/activity-methods.json');
  const gitRead = file => execFileSync('git', ['-C', root, 'show', revision + ':' + businessRoot + file]);
  const indexBytes = gitRead(indexPath);
  const manifest = JSON.parse(indexBytes);
  assert.equal(manifest.workflow_key, workflows[index]);
  const methods = manifest.activities;
  assert(Array.isArray(methods) && methods.length === slots[index]);
  const files = new Map([[workflowPath, gitRead(workflowPath)], [indexPath, indexBytes]]);
  const keys = methods.map(entry => {
    const sharedDeviceSkill = number === 101 && ['douyin_video_processing.preflight', 'douyin_video_processing.cleanup'].includes(entry.activity_ref);
    assert(entry.activity_ref.startsWith(workflows[index] + '.') || sharedDeviceSkill, 'Activity 引用指向其他 Workflow');
    assert(new RegExp('^' + skillsRoot + 'douyin-leadgen-activity-[a-z0-9-]+/SKILL\\.md$').test(entry.skill_path));
    const bytes = gitRead(entry.skill_path);
    const version = bytes.toString('utf8').match(/^  version: ([\w.+-]+)$/m)?.[1];
    assert.equal(version, entry.skill_version, entry.skill_path);
    files.set(entry.skill_path, bytes);
    return entry.activity_ref.split('.').at(-1);
  });
  assert.equal(new Set(keys).size, keys.length);
  return {workflowPath, files, keys, methods};
}

async function checkEvidence(runDir, expected, observation) {
  const proof = path.join(runDir, 'proof');
  async function read(name) { return (await fs.promises.readFile(path.join(proof, name), 'utf8')).trim(); }
  const parent = await read('parent');
  const child = await read('child');
  assert(uuid.test(parent) && uuid.test(child) && parent !== child, '缺少可区分的原生父子线程');
  assert.equal(await read('mcp-digest'), expected, '子 Agent 用 MCP 读取的随机输入及指定 Activity 原始字节摘要不符');
  const adb = await read('adb-cli');
  assert.equal(adb.includes('Android Debug Bridge version'), true, '未证明 ADB CLI 可调用');
  const transcriptPath = observation.result.agent_process.transcript_path;
  const agentDir = path.dirname(transcriptPath);
  const transcript = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(transcript.find(event => event.type === 'thread.started')?.thread_id, parent);
  const stderr = fs.readFileSync(path.join(agentDir, 'stderr.log'), 'utf8');
  assert.doesNotMatch(stderr, /no rollout found/i, '原生子 Agent 于当前次启动时未取得父线程 rollout');
  const frozen = path.join(agentDir, 'frozen');
  const input = parseJson(path.join(frozen, 'workflow-run-input.json'));
  assert.deepEqual(input.resources ?? {}, {});
  assert.equal(observation.result.agent_process.exit_code, 0);
  assert.equal(observation.result.workflow_result.status, 'needs_review');
  assert.equal(observation.status, 'blocked');
  assert.equal(observation.reason, observation.result.workflow_result.summary);
  return {parent, child, mcpActivityDigestMatches: true, adbCli: true, noRolloutErrors: true, frozen, businessResources: false,
    agentStatus: observation.result.workflow_result.status, closeout: observation.status, closeoutReason: observation.reason};
}

function isolatedInstructions(dir, activity) {
  const proof = path.join(dir, 'proof');
  return [
    '这是只有合成文件输入的隔离验收。只准读取冻结 Skill，执行 node_repl MCP 摘要探针和 adb version。不得读取任何凭据、进入手机或业务数据库，不得对任何对象外发。',
    '主 Agent 先读冻结的 Workflow Skill，并将自己的 CODEX_THREAD_ID 写入 ' + path.join(proof, 'parent') + '。使用原生 spawn_agent 显式设置 fork_turns=none 启动独立的子 Agent。将下方全部隔离验收要求、文件位置和冻结 Activity Skill 的绝对路径传给子 Agent：' + activity + '。子 Agent 无需继承父会话。',
    '子 Agent 必须通过 node_repl MCP 使用 node:fs 读取 ' + path.join(proof, 'challenge') + ' 与指定冻结 Activity Skill 的原始字节，按随机输入在前、Skill 原始字节在后的顺序使用 Buffer.concat 拼接。用 node:crypto 算 SHA256 十六进制，并在同一 MCP 调用中写入 ' + path.join(proof, 'mcp-digest') + '。子 Agent 另用 shell 将自己的 CODEX_THREAD_ID 写到 ' + path.join(proof, 'child') + '，将 command -v adb 和 adb version 的结果写到 ' + path.join(proof, 'adb-cli') + '，禁止调用其他 adb 子命令。',
    '核对冻结输入没有业务资源，将结论与本单 task_id、run_id 写入工作目录 workflow-result.json。证据填写 [{ "ref": "fixture:native-mcp-digest" }]。状态写 needs_review，明确没有业务产物。',
  ].join('\n');
}

function checkUnverifiedCloseout(api, job, observed, observation) {
  const syntheticResult = { ...observed.output, workflow_result: {
    task_id: job.task_id, run_id: job.run_id, status: 'completed',
    summary: '隔离负例的合成完成回执', evidence: [{ ref: 'fixture:unverified-workflow-closeout' }],
  } };
  delete syntheticResult.workflow_verification;
  const proof = api.verifyFoundationObservation(job, { ...observed, output: syntheticResult });
  assert.equal(proof.status, 'blocked', '生产结单函数未拒绝无独立凭证的 completed');
  assert.equal(proof.reason, 'foundation_workflow_verification_required');
  assert.equal(proof.workflow_status, 'SUCCESS');
  return {
    task_id: job.task_id, run_id: job.run_id,
    agent_reported_status: observation.result.workflow_result.status,
    agent_reconciled_status: observation.status,
    synthetic_reported_status: syntheticResult.workflow_result.status,
    synthetic_reconciled_status: proof.status,
    synthetic_reconciliation_reason: proof.reason,
  };
}

async function checkRun({api, config, output, skills, revision, index}) {
  const number = 101 + index;
  const key = workflows[index];
  const directory = path.join(output, String(number));
  const bundles = path.join(directory, 'bundles');
  const states = path.join(directory, 'states');
  const installed = path.join(bundles, centralRepo, revision);
  const proofDir = path.join(directory, 'proof');
  fs.mkdirSync(installed, {recursive:true, mode:0o700});
  fs.mkdirSync(states, {mode:0o700});
  fs.mkdirSync(proofDir, {mode:0o700});
  const challenge = randomBytes(32);
  fs.writeFileSync(path.join(proofDir, 'challenge'), challenge, {mode:0o600});
  const files={};
  for (const [relative, bytes] of skills.files) {
    const file=path.join(installed, relative);
    fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700});
    fs.writeFileSync(file,bytes,{mode:0o600});
    files[relative]=sha256(bytes);
  }
  const workflowAgent={workflow_skill:skills.workflowPath, support_files:[...skills.files.keys()].filter(file=>file!==skills.workflowPath)};
  const activities=skills.keys.map((activity,order)=>({key:activity,order:order+1,budget:{max_duration_s:180,heartbeat_s:1},
    failure:{empty_ok:[],retryable:[],fatal:['error'],needs_human:{cases:[]}},
    runtime:{phase:'source',protocol:'json-stdio-v1',entry:'unused.mjs'}}));
  const document=JSON.stringify({schema_version:1,contract:{workflow:key,activities},
    profile:{commander:{provider:'codex'},workflow_agent:workflowAgent,files}});
  fs.writeFileSync(path.join(installed,'profile.json'),document,{mode:0o600});
  const runtime={kind:'commander-foundation-v1',
    profile_ref:{repo:centralRepo,revision,path:'profile.json',digest:'sha256:'+sha256(document)},timeout_ms:420000};
  const workflow={id:randomUUID(),workflow_id:randomUUID(),payload_sha256:sha256(randomBytes(16)),
    payload:{contract:{key},activities:skills.keys.map(slot_key=>({slot_key}))}};
  const machine_id='isolated-skill-'+number;
  const release={target:machine_id+'/'+key,payload:{components:[{kind:'code',...runtime.profile_ref},
    ...Object.entries(files).map(([relative,hash])=>({kind:'skill',repo:centralRepo,revision,path:relative,digest:'sha256:'+hash})),
  ],workflows:[workflow]}};
  const task_id=randomUUID(),run_id=randomUUID();
  const activitySkill = skills.methods[0].skill_path;
  const frozenSkill = path.join(states, run_id, 'workflow-agent', 'frozen', activitySkill);
  const job={task_id,run_id,machine_id,runtime,release,
    definition:{workflow_id:workflow.workflow_id,workflow_definition_version_id:workflow.id,snapshot_sha256:workflow.payload_sha256},
    deadline_ms:Date.now()+180000,input:{run_tag:run_id,isolated_test_only:isolatedInstructions(directory,frozenSkill)}};
  let observed;
  let observation;
  const request=async (route,body)=>{
    if(route==='/claim')return {job};
    if(route.endsWith('/ready')){
      const registered=api.parseFoundationProfile(body.profile_document,runtime,release,workflow);
      assert.deepEqual(registered.profile.workflow_agent,workflowAgent);
      assert.equal(undefined,registered.profile.adapter);
      job.run=api.preparedFoundationRun(job,registered.contract,body.runtime_revision);
      job.execution_mode='native-parent';
      assert.equal(job.run.definition_sha256,body.definition_sha256);
      return {run:job.run};
    }
    assert(route.endsWith('/reconcile'),route);
    observed = await api.readFoundationWorkflow(job.run);
    observation = api.verifyFoundationObservation(job, observed);
    fs.writeFileSync(path.join(directory,'observation.json'),JSON.stringify(observation,null,2)+'\n',{mode:0o600});
    return {task_id,run_id,status:observation.status};
  };
  const answer=await api.runFoundationWorkerOnce({...config,machine_id,bundle_root:bundles,state_root:states},{request});
  assert.equal(answer.status,'blocked');
  const evidence=await checkEvidence(directory, sha256(Buffer.concat([challenge, skills.files.get(activitySkill)])), observation);
  for (const [file,digest] of Object.entries(files)) {
    assert.equal(sha256(fs.readFileSync(path.join(evidence.frozen,file))),digest,file);
  }
  return {
    evidence: {number,key,slots:skills.keys,task_id,run_id,readActivitySkill:activitySkill,...evidence},
    closeoutProbe: number === 102 ? checkUnverifiedCloseout(api, job, observed, observation) : undefined,
  };
}

async function setupScratch(client, brain, dbUrl, body) {
  const id=randomUUID().replaceAll('-','');
  const schema='native_skill_e2e_'+id,dbos='native_skill_dbos_'+id;
  const vars={COMMANDER_DATABASE_URL:dbUrl,COMMANDER_DATABASE_SCHEMA:schema,COMMANDER_DBOS_SCHEMA:dbos,DBOS_DURABLE_ENABLED:'true'};
  Object.assign(process.env,vars);
  try {
    const db=await client.query('SELECT current_database() AS name');
    assert.equal(db.rows[0].name,'cecelia_scratch');
    await client.query('CREATE SCHEMA '+schema);
    await client.query('SET search_path TO '+schema);
    for (const file of ['558_commander_activity_actions.sql','559_commander_activity_attempts.sql']) {
      await client.query(fs.readFileSync(path.join(brain,'migrations',file),'utf8'));
    }
    return await body();
  } finally {
    if ((await client.query('SELECT current_database() AS name')).rows[0]?.name==='cecelia_scratch') {
      await client.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
      await client.query('DROP SCHEMA IF EXISTS '+dbos+' CASCADE');
    }
    await client.end();
  }
}

async function main() {
  const values=args();
  if(!values)return;
  assert.equal(process.platform,'darwin','本入口验证 Mac Studio Worker');
  const dbUrl=scratchDb();
  const brain=path.join(fs.realpathSync(values['worker-root']),'packages','brain');
  const req=createRequire(path.join(brain,'package.json'));
  const {Client}=req('pg');
  const localFile=file=>pathToFileURL(path.join(brain,file)).href;
  const api={
    ...await import(localFile('scripts/commander-workflow/foundation-worker.mjs')),
    ...await import(localFile('src/workflow-foundation/contracts.js')),
    ...await import(localFile('src/workflow-foundation/reconcile.js')),
  };
  const config=parseJson(fs.realpathSync(values['worker-config']));
  const revision=values['skills-revision'];
  const central=fs.realpathSync(values['skills-root']);
  const skills=workflows.map((_,index)=>readSkills(central,revision,101+index,index));
  const output=path.resolve(values['output-dir']);
  fs.mkdirSync(output,{mode:0o700});
  const client=new Client({connectionString:dbUrl});
  await client.connect();
  const report = { centralRevision: revision, runs: [] };
  await setupScratch(client, brain, dbUrl, async () => {
    for (const [index, workflowSkills] of skills.entries()) {
      const { evidence, closeoutProbe } = await checkRun({api,config,output,revision,skills:workflowSkills,index});
      report.runs.push(evidence);
      if (closeoutProbe) report.closeoutProbe = closeoutProbe;
      fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', {mode:0o600});
      process.stdout.write(JSON.stringify({flow:evidence.number,mcpActivityDigestMatches:evidence.mcpActivityDigestMatches,
        noRolloutErrors:evidence.noRolloutErrors,closeout:evidence.closeout})+'\n');
    }
    assert(report.closeoutProbe, '缺少独立的 102 结单负例');
  });
}

main().catch(error=>{
  // A worker may send database details in error messages. Emit the local assertion only.
  const message=error instanceof assert.AssertionError?error.message:
    error.code==='ENOENT'?'验收输入或产物路径不存在':error.code||error.name;
  process.stderr.write('隔离验收失败：'+message+'\n');
  process.exitCode=1;
});
