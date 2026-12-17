import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

function objectiveFor(workspace,prompt,resuming) {
  const guidance='按本单指令完成任务并核验。遇到可恢复问题，查明原因后继续，记录处理办法。每次恢复先核对现场和已有回执，确认执行结果前禁止重复有副作用的操作。若已写 workflow-result.json，停止业务动作，按实际结果完成或标记受阻。';
  const objective=guidance+'\n'+prompt.trim();
  if([...objective].length<=4000)return objective;
  const file=path.join(workspace,'..','workflow-owner-prompt.txt');
  if(!resuming)fs.writeFileSync(file,prompt,{flag:'wx',mode:0o400});
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size!==Buffer.byteLength(prompt)||fs.readFileSync(fd,'utf8')!==prompt)
      throw Error('workflow_parent_prompt_drift');
  }finally{fs.closeSync(fd);}
  return guidance+'\n先分段读完本单指令，遇输出截断或中间省略须缩小范围补读，确认无遗漏再执行。文件 '+file+'，SHA-256 '+createHash('sha256').update(prompt).digest('hex');
}

export function workflowSession({send, workspace, prompt, onThread, threadId, finish, fail}) {
  const objective=objectiveFor(workspace,prompt,!!threadId);
  const pending=new Map();
  let serial=0, closed=false, running=false;
  function stop(code){
    if(closed)return;
    closed=true;
    if(code)fail(code);
    else finish();
  }
  function request(method, params, callback){
    const id=++serial;
    pending.set(id,callback);
    send({id,method,params});
  }
  function checkGoal({goal},next){
    if(goal?.threadId!==threadId||goal.objective!==objective)return stop('workflow_parent_goal_mismatch');
    if(['complete','blocked'].includes(goal.status)||fs.existsSync(path.join(workspace,'workflow-result.json')))return stop();
    if(goal.status==='paused')return stop('workflow_parent_goal_paused');
    if(goal.status!=='active')return stop('workflow_parent_goal_unavailable');
    next?.();
  }
  // 0.167.1 starts a turn on activation and on resume of an active goal.
  function open(resuming){
    const params=resuming?{threadId,cwd:workspace}:{cwd:workspace,ephemeral:false};
    request(resuming?'thread/resume':'thread/start',params,({thread,model})=>{
      if(typeof thread?.id!=='string'||!thread.id||thread.ephemeral!==false||thread.cwd!==workspace
        ||resuming&&thread.id!==threadId)return stop('workflow_parent_thread_mismatch');
      if(!resuming){
        threadId=thread.id;
        onThread(threadId,model);
        request('thread/goal/set',{threadId,status:'active',objective},result=>{
          checkGoal(result,()=>{running=true;});
        });
      }else running=true;
    });
  }
  request('initialize',{clientInfo:{name:'cecelia_worker',version:'1.0'},capabilities:{experimentalApi:true}},()=>{
    send({method:'initialized',params:{}});
    if(!threadId)return open(false);
    request('thread/goal/get',{threadId},result=>checkGoal(result,()=>open(true)));
  });
  return message=>{
    if(closed)return;
    if(message.method&&message.id!=null){
      const response=['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(message.method)
        ?{result:{decision:'decline'}}:{error:{code:-32601,message:'Unsupported client request'}};
      send({id:message.id,...response});
      return;
    }
    if(message.id!=null){
      const callback=pending.get(message.id);
      pending.delete(message.id);
      if(!callback||message.error||!message.result)return stop('workflow_parent_protocol_failed');
      callback(message.result);
      return;
    }
    const {method,params}=message;
    if(!running||params?.threadId!==threadId)return;
    if(method!=='turn/completed')return;
    if(params.turn?.status!=='completed')return stop('workflow_parent_turn_failed');
    request('thread/goal/get',{threadId},checkGoal);
  };
}
