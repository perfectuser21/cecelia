import {verificationTool,toolResponse} from './verification-channel.mjs';
import {readWorkspaceResult} from './workflow-result.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

function objectiveFor(workspace,prompt,resuming) {
  const guidance='按本单指令完成任务并核验。遇到可恢复问题，查明原因后继续，记录处理办法。每次恢复先核对原 Goal、原线程、冻结版本、租约、残留执行者和已有回执。按本单可信原件逐项确认完成范围，从第一个未完成项继续，已确认动作不得重放。子活动可恢复错误由主 Agent 查证后处理，不能重设目标或延长截止。确认执行结果前禁止重复有副作用的操作。目标未达时，failed 或 needs_review 回执不能自行结束活跃目标。先核对归属、原件、未决副作用与业务截止。能安全恢复则换方法继续原任务，保留证据并更新复盘与 workflow-result.json。结果未知只查证，不重放。只有核验达标才完成目标。遇到已核实的硬性阻碍（含无法安全恢复、无授权或业务到期），写明证据并将目标标记 blocked，不空转。';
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

export function workflowSession({verification,flow,record,reportProgress,send, taskId, runId, businessDeadlineMs, workspace, prompt, onThread, threadId, finish, fail}) {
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
  function checkGoal({goal},next,{firstActivation=false}={}){
    if(goal?.threadId!==threadId||goal.objective!==objective)return stop('workflow_parent_goal_mismatch');
    if(['complete','blocked'].includes(goal.status))return stop();
    if(goal.status==='paused')return stop('workflow_parent_goal_paused');
    if(goal.status!=='active')return stop('workflow_parent_goal_unavailable');
    // 新目标可能已写完首轮回执，先消费排队的活动通知，在父轮完成后再核对。
    if(!firstActivation&&fs.existsSync(path.join(workspace,'workflow-result.json'))){
      // 只在当前活跃线程继续核查。重启遇到回执时交回宿主，防止重放。
      if(!running||!taskId||!runId||!(Date.now()<businessDeadlineMs))return stop();
      let result;
      try{result=readWorkspaceResult(workspace);}catch{return stop();}
      if(result?.task_id!==taskId||result.run_id!==runId||
        !['needs_review','failed'].includes(result.status))return stop();
    }
    next?.();
  }
  // 0.167.1 starts a turn on activation and on resume of an active goal.
  function open(resuming){
    const params=resuming?{threadId,cwd:workspace}:{cwd:workspace,ephemeral:false};
    if(verification&&!resuming)params.dynamicTools=[verificationTool(verification.instances,verification.mode),...(flow?[flow.tool]:[])];
    request(resuming?'thread/resume':'thread/start',params,({thread,model})=>{
      if(typeof thread?.id!=='string'||!thread.id||thread.ephemeral!==false||thread.cwd!==workspace
        ||resuming&&thread.id!==threadId)return stop('workflow_parent_thread_mismatch');
      if(!resuming){
        threadId=thread.id;
        onThread(threadId,model);
        if(fs.existsSync(path.join(workspace,'workflow-result.json')))return stop();
        request('thread/goal/set',{threadId,status:'active',objective},result=>{
          checkGoal(result,()=>{running=true;},{firstActivation:true});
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
      if(message.method==='item/tool/call'&&verification&&running){
        if(flow&&message.params?.tool===flow.tool.name){
          send({id:message.id,result:flow.report(threadId,message.params,record,reportProgress)});
          return;
        }
        if(flow&&!flow.canVerify(message.params?.arguments?.instance_key)){
          send({id:message.id,result:{success:false,contentItems:[{type:'inputText',text:'尚未到达该核验节点。'}]}});
          return;
        }
        void toolResponse(verification,threadId,message.params).then(result=>{
          if(!closed)send({id:message.id,result});
        }).catch(()=>stop('workflow_parent_verification_failed'));
        return;
      }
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
