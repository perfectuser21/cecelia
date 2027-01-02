import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

export function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'workflow-parent-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const sourceDir=path.join(root,'source'),runDir=path.join(root,'run'),home=path.join(root,'auth');
  for(const directory of [sourceDir,runDir,home]) fs.mkdirSync(directory,{mode:0o700});
  fs.writeFileSync(path.join(home,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'fixture-credential'}),{mode:0o600});
  function pin(file,content) {
    const target=path.join(sourceDir,file);
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    fs.writeFileSync(target,content);
    return {path:file,sha256:sha(content)};
  }
  return {
    sourceDir,runDir,workflowSkill:pin('workflow/SKILL.md','Open ../arbitrary-child/SKILL.md if needed'),
    supportFiles:[pin('arbitrary-child/SKILL.md','The workflow owns this method')],
    input:{sample:'fixture'},taskId:randomUUID(),runId:randomUUID(),deadlineMs:Date.now()+10000,
    codexAuth:{mode:'api-only',home},codex:{command:process.execPath,command_sha256:sha(fs.readFileSync(process.execPath))},
  };
}

export function nativeFixture(action) {
  const source=appServerFixture(action);
  const invocations=[];
  return {invocations,spawnProcess(command,args,options){
    invocations.push({command,args,options});
    return spawn(process.execPath,['-e',source],options);
  }};
}

// A real child process keeps stdin open across the entire JSONL handshake.
// The injected action runs only when a goal becomes active.
export function appServerFixture(action='finishTurn();') {
  return `
    const fs=require('node:fs'), assert=require('node:assert/strict');
    const threadId='92abf594-b928-4275-b0aa-e6673f5e65e3', turnId=require('node:crypto').randomUUID();
    const thread={id:threadId,ephemeral:false,cwd:process.cwd(),turns:[]};
    const send=message=>console.log(JSON.stringify(message));
    const notify=(method,params)=>send({method,params:{threadId,...params}});
    let goal=fs.existsSync('goal.json')?JSON.parse(fs.readFileSync('goal.json')):null;
    function runGoal() {
      if(goal?.status!=='active')return;
      notify('turn/started',{turn:{id:turnId,status:'inProgress',items:[]}});
      ${action}
    }
    function finishTurn() {
      goal.status='complete';
      notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}});
    }
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id,params}=JSON.parse(line);
      const reply=result=>send({id,result});
      fs.appendFileSync('requests.jsonl',line+'\\n');
      switch(method){
        case 'initialize': return reply({userAgent:'test-app-server'});
        case 'initialized': return;
        case 'thread/start':
          assert.equal(params.ephemeral,false);
          assert.equal(params.cwd,thread.cwd);
          reply({thread,model:'fixture-parent'});
          return send({method:'thread/started',params:{thread}});
        case 'thread/resume':
          assert.equal(params.threadId,threadId);
          reply({thread,model:'fixture-parent'});
          return runGoal();
        case 'thread/goal/get':
          assert.equal(params.threadId,threadId);
          return reply({goal});
        case 'thread/goal/set': {
          assert.equal(params.threadId,threadId);
          goal={...goal,...params};
          assert(goal.objective);
          fs.writeFileSync('goal.json',JSON.stringify(goal));
          reply({goal});
          return runGoal();
        }
        case undefined:
          if(id==='route'&&globalThis.follow)return globalThis.follow();
          if(id==='verify-test'){
            fs.writeFileSync('tool-response.json',line);
            return finishTurn();
          }
          throw Error('Unexpected client response');
        default: throw Error('Unexpected method '+method);
      }
    });
  `;
}
