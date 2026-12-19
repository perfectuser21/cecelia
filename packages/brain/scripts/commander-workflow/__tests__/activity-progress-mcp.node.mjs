import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';

export function activityProgressTests(fixture,nativeFixture){
test('Activity progress accepts only the trusted structured MCP event while Codex is running',async t=>{
  const launch=fixture(t),events=[];
  launch.activityKeys=['prepare','inspect'];
  launch.onActivityProgress=event=>events.push(event);
  const protocol='foundation-activity-progress/v1';
  const server='foundation_activity_progress';
  const marker='FOUNDATION_ACTIVITY start prepare';
  const receipt=(action,id,override={})=>({type:'mcpToolCall',server,tool:'report',
    status:'completed',error:null,arguments:{id,action},result:{structuredContent:{protocol,id,action}},...override});
  const fakeTool=receipt('start','inspect');
  const progressCommand=step=>`printf 'FOUNDATION_ACTIVITY %s %s\\\\n' ${step}`;
  const cliShell=program=>`/bin/zsh -lc "${program}"`;
  const completedCommand=(command,aggregatedOutput,exitCode=0)=>({type:'commandExecution',status:exitCode?'failed':'completed',exitCode,command,aggregatedOutput});
  const lines=[
    {type:'agentMessage',text:JSON.stringify(fakeTool)},
    completedCommand(cliShell('adb shell uiautomator dump'),JSON.stringify(fakeTool)),
    completedCommand(cliShell("date +%s; pwd; ls; test -f source; "+progressCommand('start prepare')), '1796911967\n/run/workspace\nsource\n'+marker+'\n'),
    {type:'agentMessage',text:'FOUNDATION_ACTIVITY start preflight'},
    completedCommand(cliShell(progressCommand('start unknown')), 'FOUNDATION_ACTIVITY start unknown\n'),
    completedCommand(cliShell(progressCommand('fail prepare')), 'FOUNDATION_ACTIVITY fail prepare\n',1),
    completedCommand(cliShell('adb shell uiautomator dump'), 'FOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(`cat evidence.txt\n${progressCommand('start inspect')}`), 'FOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(`date +%s; cat evidence.txt; ${progressCommand('start inspect')}`), '1796911967\nFOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(progressCommand('start inspect')), 'FOUNDATION_ACTIVITY start prepare\n'),
    completedCommand(cliShell(progressCommand('start prepare')), 'FOUNDATION_ACTIVITY start prepare\nFOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(`date +%s\n${progressCommand('start prepare')}`), '1796911967\nFOUNDATION_ACTIVITY start prepare\n'),
    completedCommand(cliShell(`date +%s; ${progressCommand('delivered prepare')}`), '1796911968\nFOUNDATION_ACTIVITY delivered prepare\n'),
    completedCommand(cliShell(progressCommand('start inspect')), 'FOUNDATION_ACTIVITY start inspect\n'),
    receipt('start','inspect',{pluginId:'other-plugin'}),
    receipt('start','inspect',{result:{isError:true,structuredContent:{protocol,id:'inspect',action:'start'}}}),
    receipt('start','inspect',{server:'another_server'}),
    receipt('start','inspect',{tool:'another_tool'}),
    receipt('start','inspect',{status:'failed',error:{message:'tool_error'}}),
    receipt('start','unknown'),
    receipt('start','inspect',{result:{structuredContent:{protocol,id:'prepare',action:'start'}}}),
    receipt('start','inspect',{result:{structuredContent:{protocol,id:'inspect',action:'start',run_id:'other'}}}),
    receipt('start','prepare'),receipt('delivered','prepare'),receipt('start','inspect'),receipt('fail','inspect'),
  ];
  const native=nativeFixture(`
    const lines=${JSON.stringify(lines)}.map((item,id)=>({...item,id:String(id),cwd:thread.cwd,commandActions:[]}));
    notify('item/completed',{threadId:require('node:crypto').randomUUID(),turnId,item:lines.at(-1)});
    notify('item/started',{turnId,item:lines.at(-1)});
    const payload=lines.map(item=>JSON.stringify({method:'item/completed',params:{threadId,turnId,item}})+'\\n').join('');
    process.stdout.write(payload.slice(0,payload.length-46));
    setTimeout(()=>process.stdout.write(payload.slice(-46)),5);
    setTimeout(finishTurn,300);
  `);
  let ended=false;
  const completed=runCodexWorkflowParent(launch,native).then(()=>{ended=true;});
  for(let attempt=0;attempt<200&&events.length<4&&!ended;attempt++)
    await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(events,[{id:'prepare',action:'start'},{id:'prepare',action:'delivered'},
    {id:'inspect',action:'start'},{id:'inspect',action:'fail'}]);
  assert.equal(ended,false);
  await completed;
  const {args,options}=native.invocations[0];
  assert(args.includes('mcp_servers.foundation_activity_progress.enabled_tools=["report"]'));
  assert.equal(options.env.CECELIA_INTERNAL_TOKEN,undefined);
  assert.deepEqual(options.stdio,['pipe','pipe','pipe']);
});

test('the progress MCP serves only frozen Activity IDs and exposes no other operations',()=>{
  const daemon=fileURLToPath(new URL('../activity-progress-mcp.mjs',import.meta.url));
  const report=(id,action,extra={})=>({method:'tools/call',params:{name:'report',arguments:{id,action,...extra}}});
  const requests=[{method:'tools/list'},report('prepare','start'),report('unknown','start'),report('prepare','send'),
    report('prepare','start',{task_id:'other'}),{method:'tools/call',params:{name:'adb_shell',arguments:{}}}];
  const run=spawnSync(process.execPath,[daemon,'prepare'],{
    input:requests.map((request,id)=>JSON.stringify({jsonrpc:'2.0',id,...request})+'\n').join(''),
    encoding:'utf8',timeout:5000,
  });
  assert.equal(run.status,0,run.stderr);
  const [tools,verified,...rejected]=run.stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(tools.result.tools.map(tool=>tool.name),['report']);
  assert.deepEqual(verified.result.structuredContent,{protocol:'foundation-activity-progress/v1',id:'prepare',action:'start'});
  assert.deepEqual(rejected.map(item=>item.error?.code),[-32602,-32602,-32602,-32602]);
});
}
