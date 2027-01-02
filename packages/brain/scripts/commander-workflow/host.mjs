#!/usr/bin/env node
import {verificationSession} from './verification-channel.mjs';
// 独立opt-in宿主：受信清单冻结实现；业务表只走显式迁移，DBOS管理自己的系统schema。
// adapter是操作者提供的受信代码，必须在files中声明其活动/Skill依赖；不是模型可选的插件。
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import pg from 'pg';
import {normalizeCodexAuth} from '../coding-workflow/lib/codex-auth.mjs';
import {DBOS} from '@dbos-inc/dbos-sdk';
import {configureCommanderWorkflow,startCommanderWorkflow} from '../../src/durable/commander-workflow.js';
import {createCommanderActionStore} from '../../src/durable/commander-action-store.js';
import {createCodexCommander} from '../../src/orchestrator/commander-codex.js';
import {createRunLedger} from '../../src/orchestrator/commander-usage-ledger.js';
import {durableWrite} from '../../src/orchestrator/activity-supervisor.js';
import {digest,normalizeCommanderRun} from '../../src/orchestrator/commander-decision.js';
import {isMainModule,databaseConfig,ownerKey,withWorkflowClient,assertStoredRun} from './runtime-support.mjs';
import {readPreflightDiagnostic} from './skill-tools-mcp.mjs';
import {startHostHeartbeat} from './host-heartbeat.mjs';
import {withDelegatedRunOwnership} from './delegated-run-ownership.mjs';
import {bindWorkerAdb} from './activity-adb.mjs';
import {nativeRecovery} from './native-recovery.mjs';
import {runCodexWorkflowParent,frozenFile} from './codex-workflow-parent.mjs';
import {runAgentsWorkflowParent} from './agents-workflow-parent.mjs';
import {AGENTS_CLEANUP_BUDGET_MS} from '../../src/lib/openai-agents-cleanup.js';
import {openAgentRootControl} from './agent-root-control.mjs';
import {readWorkflowResult} from './workflow-result.mjs';
import {runWorkflowVerifier} from './workflow-verifier.mjs';
import {validNativeWorkflowVerification,validWorkflowResult} from '../../src/workflow-foundation/workflow-result.js';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const runtimeFiles = ['runtime-support.mjs','host-heartbeat.mjs','supervisor-closeout.mjs','supervise.mjs','skill-adapter.mjs','activity-handoff.mjs','checker-evidence.mjs','checker-agent-protocol.mjs','skill-worker.mjs','activity-adb.mjs','skill-protocol.mjs','skill-tools-mcp.mjs','registered-image.mjs','session-group.mjs','../../src/orchestrator/activity-supervisor.js','../../src/orchestrator/activity-supervisor-state.cjs','host.mjs','../../src/durable/commander-workflow.js','../../src/durable/commander-action-store.js',
  '../../src/orchestrator/commander-usage-ledger.js','../../src/orchestrator/commander-usage-ledger-summary.js',
  '../../src/orchestrator/commander-repair.js','../../src/orchestrator/commander-decision.js','../../src/orchestrator/commander-codex.js',
  '../coding-workflow/lib/codex-judge.mjs','../coding-workflow/lib/claude.mjs','../coding-workflow/lib/codex-session.mjs',
  '../coding-workflow/lib/provenance-path.mjs','../coding-workflow/lib/preview-bridge.mjs','../../../../package-lock.json',
  '../../src/orchestrator/activity-runtime.js','../../src/orchestrator/activity-contract.js','../../src/orchestrator/activity-process.js','../../src/orchestrator/activity-judgment.js'];
const nativeLaunchFiles = ['activity-transitions.mjs','verification-channel.mjs','native-recovery.mjs','capability-cli.mjs','workflow-capabilities.mjs','codex-workflow-parent.mjs','activity-progress-mcp.mjs','workflow-app-server.mjs','workflow-agent-bindings.mjs','workflow-agent-roles.mjs','agents-workflow-parent.mjs','agents-host-tool.mjs','../../src/lib/openai-agents-client.js','../../src/lib/openai-agents-cleanup.js','../../src/lib/openai-agents-worker-tool.js','agent-root-control.mjs','delegated-run-ownership.mjs','workflow-result.mjs','run-review-policy.json','../../src/workflow-foundation/run-report.js','workflow-verifier.mjs','../../src/workflow-foundation/workflow-result.js'];
export function agentsExecutionDeadline(jobDeadline,cleanupDeadline,now=Date.now()) {
  return Math.min(jobDeadline,cleanupDeadline-Math.min(AGENTS_CLEANUP_BUDGET_MS,Math.floor(Math.max(0,cleanupDeadline-now)/3)));
}
export function loadCommanderManifest(filename) {
  const manifest = JSON.parse(fs.readFileSync(filename,'utf8')), profile = manifest.profile;
  const apiActivity=profile?.workflow_agent===undefined&&profile?.skill_runtime?.activity_provider==='openai_agents'
    &&profile.skill_runtime?.tool_isolation==='registered_only'&&profile.skill_runtime?.host_tools;
  const pair=apiActivity&&profile.commander?.provider==='openai_agents'&&profile.adapter===undefined
    &&typeof profile.skill_runtime.workflow_skill==='string'&&Object.hasOwn(profile.files??{},profile.skill_runtime.workflow_skill);
  if (!profile || !path.isAbsolute(profile.cwd) || !pair&&profile.workflow_agent===undefined&&(typeof profile.adapter !== 'string' || !profile.files?.[profile.adapter])
    || !['codex','adapter','openai_agents'].includes(profile.commander?.provider)
    || profile.commander?.provider==='openai_agents' && (profile.workflow_agent===undefined&&!apiActivity
      || typeof profile.commander.model!=='string' || !/^[A-Za-z0-9._-]{1,100}$/.test(profile.commander.model)
      || profile.workflow_agent?.resource_provider!==undefined)) throw Error('commander_profile_invalid');
  if(profile.codex_auth!==undefined)profile.codex_auth=normalizeCodexAuth(profile.codex_auth,profile.commander.codexHome);
  const cwd = fs.realpathSync(profile.cwd);
  function verifySource() {
    for (const [entry,expected] of Object.entries(profile.files)) {
      if (!/^[a-f0-9]{64}$/.test(expected) || path.isAbsolute(entry)) throw Error('commander_profile_invalid');
      const resolved = fs.realpathSync(path.resolve(cwd,entry));
      if (!resolved.startsWith(cwd+path.sep) || hash(fs.readFileSync(resolved)) !== expected) throw Error('commander_source_drift');
    }
    if (Object.entries(kernel).some(([file,expected]) => hash(fs.readFileSync(new URL(file,import.meta.url))) !== expected)) throw Error('commander_runtime_source_drift');
    if (profile.workflow_agent===undefined&&manifest.run.contract.activities.some(a => !profile.files[a.runtime.entry])) throw Error('commander_source_unfrozen');
  }
  const providerDirectory = new URL('../coding-workflow/lib/',import.meta.url);
  const implementationFiles = [
    ...runtimeFiles,
    ...(profile.verification_plan?['phase-observations.mjs','foundation-worker.mjs','foundation-worker-bundle.mjs','foundation-verification-host.mjs','verification-source.mjs']:[]),
    ...(profile.workflow_agent === undefined && !apiActivity ? [] : [...nativeLaunchFiles,'native-action.mjs']),
    ...(apiActivity ? ['agents-activity-worker.mjs','activity-owner-channel.mjs','../../src/orchestrator/commander-agents.js'] : []),
    ...fs.readdirSync(providerDirectory).filter(p => p.endsWith('.mjs')).map(p => '../coding-workflow/lib/'+p),
  ];
  const kernel = Object.fromEntries(implementationFiles.map(p => [p,hash(fs.readFileSync(new URL(p,import.meta.url)))]));
  verifySource();
  const revision = digest({profile,kernel});
  return {profile:{...profile,cwd},verifySource,revision,run:{...manifest.run,runtime_revision:revision}};
}
async function runNativeCommanderHost({profile,verifySource,run,manifestPath,resultPath,url,schema,dbosSchema}) {
  const apiKey=profile.commander.provider==='openai_agents'?process.env.OPENAI_AGENTS_API_KEY:undefined;
  if(profile.commander.provider==='openai_agents') {
    delete process.env.OPENAI_AGENTS_API_KEY;
    if(typeof apiKey!=='string'||!apiKey.trim())throw Error('agents_api_key_unavailable');
  }
  const rootScope=process.env.COMMANDER_AGENT_ROOT_SCOPE;
  const agentRoot=openAgentRootControl(rootScope,run);
  const readbackVerifier=process.env.FOUNDATION_READBACK_VERIFIER_SHA256;
  delete process.env.COMMANDER_AGENT_ROOT_SCOPE;
  delete process.env.FOUNDATION_READBACK_VERIFIER_SHA256;
  const stopHeartbeat=startHostHeartbeat({task_id:run.task_id,run_id:run.run_id,definition_sha256:run.definition_sha256});
  const pool=new pg.Pool({...databaseConfig(url,{schema}),max:5});
  try {
    return await withDelegatedRunOwnership({runId:run.run_id,databaseUrl:url,execute:async({signal,assertOwnership})=>{
      const verify=async()=>{await assertOwnership();verifySource();};
      await verify();
      await withWorkflowClient(url,dbosSchema,client=>assertStoredRun(client,run));
      if((await pool.query('SELECT current_schema() AS schema')).rows[0].schema!==schema)
        throw Error('commander_action_schema_mismatch');
      const pin=file=>({path:file,sha256:profile.files[file]});
      const runDir=path.dirname(manifestPath);
      const actionStore=createCommanderActionStore(pool);
      let recovery;
      if(profile.commander.provider==='codex'){
        try{recovery=await nativeRecovery({pool,store:actionStore,run,verify,runDir,
          scope:agentRoot?JSON.parse(rootScope):null,readbackVerifier:readbackVerifier??null});}
        catch(error){
          if(!/^workflow_recovery_[a-z_]+$/.test(error.message))throw error;
          await verify();
          const output={task_id:run.task_id,run_id:run.run_id,status:'needs_review',business_pass:false,
            reason:error.message,runtime_revision:run.runtime_revision,definition_sha256:run.definition_sha256};
          durableWrite(resultPath,output);
          return output;
        }
      }
      const executeParent=async(job,{deadlineMs,checkpoint})=>{
        const {resource_provider:resourceEntry,result_verifier:verifierEntry}=profile.workflow_agent;
        const {codex_auth:auth,commander,agent_selection:agentSelection,verification_plan:plan,...publishedProfile}=profile;
        const verification=plan?await verificationSession({plan,run:job,store:actionStore,verify,agentRoot}):undefined;
        if(agentSelection!==undefined && agentSelection?.workflow!==job.contract.workflow)
          throw Error('workflow_agent_selection_mismatch');
        const loadPublished=async entry=>{
          const file=fs.realpathSync(path.resolve(profile.cwd,entry));
          if(!file.startsWith(profile.cwd+path.sep)||hash(fs.readFileSync(file))!==profile.files[entry])
            throw Error('workflow_hook_source_unfrozen');
          return import(pathToFileURL(file).href);
        };
        let channel,processReceipt;
        try {
          if(resourceEntry!==undefined){
            const {openWorkflowResources}=await loadPublished(resourceEntry);
            if(typeof openWorkflowResources!=='function')throw Error('workflow_resource_provider_invalid');
            const bindDevice=request=>{
              const activity=publishedProfile.skill_runtime?.activities?.[request.identity.activity_key];
              return bindWorkerAdb({...request,assertOwner:assertOwnership,controlEvidenceRoot:activity?.checker?.evidence?.roots?.[0]});
            };
            channel=await openWorkflowResources({profile:publishedProfile,run:job,runDir,signal,verify,bindDevice});
            if(!channel?.resources||typeof channel.close!=='function')throw Error('workflow_resource_channel_invalid');
            await verify();
          }
          processReceipt=commander.provider==='openai_agents' ? await runAgentsWorkflowParent({
            apiKey,model:commander.model,sourceDir:profile.cwd,runDir,run:job,input:job.input,
            deadlineMs:agentsExecutionDeadline(job.deadline_ms,deadlineMs),cleanupDeadlineMs:deadlineMs,signal,workflowSkill:pin(profile.workflow_agent.workflow_skill),
            supportFiles:(profile.workflow_agent.support_files??[]).map(pin),
          }) : await runCodexWorkflowParent({
            verification,checkpoint,registerServer:recovery.register,
            codex:{command:commander.codexBin,command_sha256:commander.codexBinSha256},
            codexAuth:auth,sourceDir:profile.cwd,runDir,agentSelection,
            taskId:job.task_id,runId:job.run_id,input:job.input,resources:channel?.resources??profile.managed_resource_assignment,deadlineMs:job.deadline_ms,cleanupDeadlineMs:deadlineMs,signal,
            registerAgentRoot:agentRoot?async pid=>{
              await verify();
              return agentRoot.registerAgentRoot(pid);
            }:undefined,
            workflowSkill:pin(profile.workflow_agent.workflow_skill),
            supportFiles:(profile.workflow_agent.support_files??[]).map(pin),
            contract:job.contract,activityKeys:job.contract.activities.map(activity=>activity.key),
            onActivityProgress:process.connected?event=>{
              if(process.connected)process.send({type:'foundation_activity_progress',...event},()=>{});
            }:undefined,
          });
        } finally {
          if(typeof channel?.close==='function')await channel.close();
        }
        const workflow_result=processReceipt.workflow_result??readWorkflowResult(runDir);
        if(verification&&workflow_result?.status==='completed')verification.requireComplete();
        if(checkpoint){
          if(!validWorkflowResult(workflow_result,job))throw Error('workflow_recovery_result_invalid');
          if(workflow_result.status==='completed'&&(verifierEntry===undefined||Date.now()>=deadlineMs))
            throw Error('workflow_recovery_verifier_required');
        }
        if(workflow_result===undefined)return processReceipt;
        const result={...processReceipt,workflow_result};
        const remaining=deadlineMs-Date.now();
        if(verifierEntry===undefined||remaining<=0||signal.aborted||workflow_result.status!=='completed'||!validWorkflowResult(workflow_result,job))
          return result;
        await verify();
        try {
          let businessReadback;
          if(readbackVerifier!==undefined&&readbackVerifier===profile.files[verifierEntry]){
            if(!agentRoot)throw Error('workflow_agent_root_readback_unavailable');
            businessReadback=await agentRoot.readback(deadlineMs);
            await verify();
          }
          const checked=await runWorkflowVerifier({entry:verifierEntry,profile:publishedProfile,
            run:job,runDir,result:workflow_result,deadlineMs,
            ...(businessReadback===undefined?{}:{businessReadback})},{signal});
          const workflow_verification={verifier_sha256:profile.files[verifierEntry],definition_sha256:job.definition_sha256,
            result_sha256:digest(workflow_result),evidence:checked?.evidence};
          if(!signal.aborted&&Date.now()<deadlineMs&&checked?.verified===true&&
            validNativeWorkflowVerification(workflow_verification,workflow_result,job,profile.files[verifierEntry]))
            result.workflow_verification=workflow_verification;
        } catch {/* Missing or unverified business evidence keeps the original delivery pending. */}
        await verify();
        if(checkpoint&&!result.workflow_verification)throw Error('workflow_recovery_verification_failed');
        return result;
      };
      const recoverParent=recovery&& (async(job,options)=>{
        if(profile.workflow_agent.resource_provider!==undefined||profile.managed_resource_assignment!==undefined)
          throw Error('workflow_recovery_resource_lease_unknown');
        const checkpoint=await recovery.recover();
        return executeParent(job,{...options,checkpoint});
      });
      configureCommanderWorkflow({executeParent,recoverParent,run,revision:run.runtime_revision,verifySource:verify,actionStore});
      DBOS.setConfig({name:'cecelia-commander-foundation',applicationVersion:run.runtime_revision,executorID:`commander-${run.run_id}`,
        systemDatabaseUrl:url,systemDatabaseSchemaName:dbosSchema});
      try {
        await DBOS.launch();
        const {workflow_id,handle}=await startCommanderWorkflow(run);
        const result=await handle.getResult();
        await verify();
        const output={...result,workflow_id,runtime_revision:run.runtime_revision,definition_sha256:run.definition_sha256};
        durableWrite(resultPath,output);
        return output;
      } finally {
        if(DBOS.isInitialized()) await DBOS.shutdown();
      }
    }});
  } finally {
    agentRoot?.close();
    stopHeartbeat();
    await pool.end();
  }
}

export async function runCommanderHost({manifestPath,resultPath}) {
  if (process.env.DBOS_DURABLE_ENABLED !== 'true') throw Error('commander_durable_unavailable');
  const {profile,verifySource,revision,run} = loadCommanderManifest(manifestPath);
  const schema = process.env.COMMANDER_DATABASE_SCHEMA ?? 'public', dbosSchema = process.env.COMMANDER_DBOS_SCHEMA ?? 'commander_workflow_dbos';
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema) || !/^[a-z][a-z0-9_]{0,62}$/.test(dbosSchema) || schema === dbosSchema) throw Error('commander_schema_invalid');
  const url = process.env.COMMANDER_DATABASE_URL;
  if (!url) throw Error('commander_database_required');
  const normalized=normalizeCommanderRun(run);
  if(profile.workflow_agent!==undefined) return runNativeCommanderHost({
    profile,verifySource,run:normalized,manifestPath,resultPath,url,schema,dbosSchema,
  });
  const apiActivity=profile.commander.provider==='openai_agents'&&profile.skill_runtime?.activity_provider==='openai_agents';
  const apiKey=apiActivity?process.env.OPENAI_AGENTS_API_KEY:undefined;
  if(apiActivity){delete process.env.OPENAI_AGENTS_API_KEY;if(typeof apiKey!=='string'||!apiKey.trim())throw Error('agents_api_key_unavailable');}
  const controlRoot=path.resolve(profile.cwd,profile.skill_runtime?.control_dir??'control');
  if(!controlRoot.startsWith(profile.cwd+path.sep))throw Error('commander_control_path_invalid');
  const stopHeartbeat=startHostHeartbeat({task_id:run.task_id,run_id:run.run_id,definition_sha256:normalized.definition_sha256});
  const pool = new pg.Pool({...databaseConfig(url,{schema}),max:5});
  const owner = new pg.Client(databaseConfig(url,{applicationName:`commander-owner-${run.run_id}`}));
  const lockKey = ownerKey(run.run_id);
  let held=false,closing=false,lost=false;
  const revoke = () => {
    lost=true;
    // 丢失独占权的独立宿主不能再提交DBOS终态；外部动作仍由新宿主只读回。
    if(held&&!closing){console.error('commander_host_ownership_lost');process.exit(1);}
  };
  owner.on('error',revoke);owner.on('end',revoke);
  const verifyOwnership = async () => {
    if(!held||lost)throw Error('commander_host_ownership_lost');
    try{await owner.query('SELECT 1');}catch{revoke();throw Error('commander_host_ownership_lost');}
    verifySource();
  };
  try {
    await owner.connect();
    held=(await owner.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired',[lockKey])).rows[0].acquired;
    if(!held)throw Error('commander_host_already_running');
    await withWorkflowClient(url,dbosSchema,client=>assertStoredRun(client,normalized));
    if((await pool.query('SELECT current_schema() AS schema')).rows[0].schema!==schema)throw Error('commander_action_schema_mismatch');
    const ledger=createRunLedger({directory:path.join(controlRoot,run.run_id,'ledger'),identity:{task_id:run.task_id,run_id:run.run_id},policy:profile.usage_budget??{}});
    // API credentials go only to the bundled runtime, never to a published adapter.
    const adapter = apiActivity ? await import('./skill-adapter.mjs') : await import(pathToFileURL(path.resolve(profile.cwd,profile.adapter)).href);
    const env = await adapter.createRuntime({profile,pool,run:normalizeCommanderRun(run),verifySource:verifyOwnership,ledger,
      ...(apiActivity?{agentApi:{apiKey,model:profile.commander.model}}:{})});
    const mainSkill=apiActivity?profile.skill_runtime.workflow_skill:undefined;
    const workflowSkill=mainSkill===undefined?undefined:new TextDecoder('utf-8',{fatal:true}).decode(
      frozenFile(profile.cwd,{path:mainSkill,sha256:profile.files[mainSkill]}));
    const decide = profile.commander.provider === 'codex' ? createCodexCommander({...profile.commander,codexAuth:profile.codex_auth,manifestPath:path.resolve(manifestPath),ledger})
      : apiActivity ? (await import('../../src/orchestrator/commander-agents.js')).createAgentsCommander({apiKey,workflowSkill,model:profile.commander.model,manifestPath:path.resolve(manifestPath),ledger}) : env.decide;
    function inspectActivityDiagnostic(activity,{identity,deadlineMs}){
      const runtime=profile.skill_runtime;
      if(runtime?.tool_isolation!=='registered_only'||!runtime.activities[activity.key]?.capability_kinds?.includes('phone_preflight'))return null;
      return readPreflightDiagnostic(path.join(controlRoot,run.run_id,'actions',identity.action_id),identity,deadlineMs,
        {config:runtime.host_tools,cwd:profile.cwd,files:profile.files});
    }
    configureCommanderWorkflow({...env,inspectActivityDiagnostic,run:normalized,decide,ledger,cwd:profile.cwd,revision,verifySource:verifyOwnership,actionStore:createCommanderActionStore(pool)});
    DBOS.setConfig({name:'cecelia-commander-foundation',applicationVersion:revision,executorID:`commander-${run.run_id}`,
      systemDatabaseUrl:url,systemDatabaseSchemaName:dbosSchema});
    await DBOS.launch();
    const {workflow_id,handle} = await startCommanderWorkflow(run);
    const result = await handle.getResult();
    const output = {...result,workflow_id,runtime_revision:revision,definition_sha256:normalizeCommanderRun(run).definition_sha256};
    durableWrite(resultPath,output);
    return output;
  } finally {
    stopHeartbeat();
    try{if(DBOS.isInitialized())await DBOS.shutdown();}
    finally{closing=true;await owner.end().catch(()=>{});await pool.end();}
  }
}
if (isMainModule(import.meta.url)) {
  const args=process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--manifest' || args[2] !== '--result') throw Error('usage: host.mjs --manifest FILE --result FILE');
  const output=await runCommanderHost({manifestPath:path.resolve(args[1]),resultPath:path.resolve(args[3])});
  console.log(JSON.stringify({status:output.status,run_id:output.run_id,result_path:path.resolve(args[3])}));
  if(!['completed','agent_exited'].includes(output.status))process.exitCode=2;
}
