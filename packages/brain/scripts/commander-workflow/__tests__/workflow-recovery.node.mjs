import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';
import {readWorkflowResult,readRunReview} from '../workflow-result.mjs';

import {runFoundationWorkerOnce} from '../foundation-worker.mjs';
import {fixture,nativeFixture} from './app-server-fixture.mjs';
  test('热恢复连续三次中断后仅续原线程，逐次撤权并退避',async t=>{
    const launch=fixture(t),events=[],starts=[],ends=[];
    launch.registerAgentRoot=async pid=>{
      starts.push(Date.now());
      events.push(['register',pid]);
      return ()=>{ends.push(Date.now());events.push(['revoke',pid]);};
    };
    const native=nativeFixture(`
      fs.appendFileSync('attempts','x');
      if(fs.statSync('attempts').size<=3)process.exit(1);
      finishTurn();
    `);
    const result=await runCodexWorkflowParent(launch,native);
    assert.equal(result.exit_code,0);
    assert.equal(native.invocations.length,4);
    assert.equal(events.length,8);
    for(let i=0;i<8;i+=2){
      assert.equal(events[i][0],'register');
      assert.deepEqual(events[i+1],['revoke',events[i][1]]);
    }
    assert(starts[2]-ends[1]>=240);
    assert(starts[3]-ends[2]>=490);
    const cwd=native.invocations[0].options.cwd;
    const requests=fs.readFileSync(path.join(cwd,'requests.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const {thread_id}=JSON.parse(fs.readFileSync(path.join(cwd,'../thread.json')));
    assert.equal(requests.filter(r=>r.method==='thread/start').length,1);
    assert.equal(requests.filter(r=>r.method==='thread/goal/set').length,1);
    assert.deepEqual(requests.filter(r=>r.method==='thread/resume').map(r=>r.params.threadId),Array(3).fill(thread_id));
  });

  test('热恢复持续崩溃时止于业务截止，不占用收尾时间',async t=>{
    const launch=fixture(t),native=nativeFixture('process.exit(1);');
    launch.deadlineMs=Date.now()+900;
    launch.cleanupDeadlineMs=launch.deadlineMs+5000;
    await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_deadline/);
    assert(Date.now()>=launch.deadlineMs&&Date.now()<launch.cleanupDeadlineMs);
    assert(native.invocations.length>=2&&native.invocations.length<=4);
  });

  test('注册跨过业务截止时不首次下发目标，仍完成撤权',async t=>{
    const launch=fixture(t),native=nativeFixture('finishTurn();');
    const registered=[],revoked=[];
    launch.deadlineMs=Date.now()+500;
    launch.cleanupDeadlineMs=launch.deadlineMs+5000;
    launch.registerAgentRoot=async pid=>{
      registered.push(pid);
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,launch.deadlineMs-Date.now()+25)));
      return ()=>{revoked.push(pid);};
    };
    await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_deadline/);
    assert.equal(registered.length,1);
    assert.deepEqual(revoked,registered);
    assert.equal(fs.existsSync(path.join(native.invocations[0].options.cwd,'goal.json')),false);
  });

  test('热恢复退避中取消后不再启动',async t=>{
    const launch=fixture(t),native=nativeFixture('process.exit(1);'),controller=new AbortController();
    launch.signal=controller.signal;
    launch.registerAgentRoot=async()=>()=>{
      if(native.invocations.length===2)setTimeout(()=>controller.abort(),30);
    };
    await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_aborted/);
    assert.equal(native.invocations.length,2);
  });

  test('热恢复遇到撤权失败立即停止',async t=>{
    const launch=fixture(t),native=nativeFixture('process.exit(1);');
    launch.registerAgentRoot=async()=>()=>{throw Error('撤权失败');};
    await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_revocation_failed/);
    assert.equal(native.invocations.length,1);
  });

  test('原线程两次续接后撤权失败，不能再注册下一进程',async t=>{
    const launch=fixture(t),native=nativeFixture('process.exit(1);');
    const registered=[],revoked=[];
    launch.registerAgentRoot=async pid=>{
      registered.push(pid);
      return async()=>{
        revoked.push(pid);
        if(revoked.length===3)throw Error('撤权失败');
      };
    };
    await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_revocation_failed/);
    assert.equal(native.invocations.length,3);
    assert.deepEqual(revoked,registered);
  });

  for(const field of ['task_id','run_id'])test(`冷启动拒绝 ${field} 不一致的完成回执，不启动执行器`,async()=>{
    const task_id=randomUUID(),run_id=randomUUID(),machine_id='test-worker';
    const job={task_id,run_id,machine_id,execution_mode:'native-parent',run:{task_id,run_id}};
    const routes=[];
    let launches=0;
    const request=async(route,body)=>{
      routes.push(route);
      if(route==='/claim')return {job};
      assert.equal(route,'/tasks/'+task_id+'/reconcile');
      assert.deepEqual(body,{machine_id,run_id});
      return {status:'completed',task_id,run_id,[field]:randomUUID()};
    };
    await assert.rejects(runFoundationWorkerOnce({machine_id},{
      taskId:task_id,request,launch:async()=>{launches++;},
    }),/foundation_worker_reconcile_identity_conflict/);
    assert.deepEqual(routes,['/claim','/tasks/'+task_id+'/reconcile']);
    assert.equal(launches,0);
  });

  test('复盘仅接受本轮受限文件，软硬链接、目录、畸形和越界内容均不参与交付',async t=>{
    const launch=fixture(t);
    const workspace=path.join(launch.runDir,'workflow-agent','workspace');
    fs.mkdirSync(workspace,{recursive:true});
    const file=path.join(workspace,'run-review.json');
    const other=path.join(launch.runDir,'outside.json');
    const job={task_id:launch.taskId,run_id:launch.runId,contract:{activities:[]}};
    const review={task_id:job.task_id,run_id:job.run_id,goal_met:false,issues:[],suggestion:'完善验证'};
    fs.writeFileSync(other,JSON.stringify(review));
    const read=()=>readRunReview(launch.runDir,job);
    assert.equal(read(),null);
    for (const make of [()=>fs.symlinkSync(other,file),()=>fs.linkSync(other,file),()=>fs.mkdirSync(file),
      ...['{',JSON.stringify(review)+' '.repeat(32769),JSON.stringify({...review,run_id:randomUUID()}),
        JSON.stringify({...review,suggestion:'密码=不可入库'})].map(data=>()=>fs.writeFileSync(file,data))]) {
      make();
      assert.equal(read(),null);
      fs.rmSync(file,{recursive:true});
    }
    fs.writeFileSync(file,JSON.stringify(review));
    assert.deepEqual(read(),review);
  });

  test('原生目标继续使用原线程核实未达标回执，不再启动一次任务',async t=>{
    const launch=fixture(t);
    const native=nativeFixture(`
      const ids={task_id:'${launch.taskId}',run_id:'${launch.runId}'};
      fs.writeFileSync('workflow-result.json',JSON.stringify({...ids,status:'needs_review'}));
      fs.writeFileSync('run-review.json',JSON.stringify({...ids,goal_met:false,issues:[],suggestion:''}));
      notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}});
      process.stdin.on('end',()=>process.exit(0));
      setTimeout(()=>{
        fs.writeFileSync('workflow-result.json',JSON.stringify({...ids,status:'completed'}));
        finishTurn();
      },250);
    `);
    await runCodexWorkflowParent(launch,native);
    assert.equal(native.invocations.length,1);
    assert.equal(readWorkflowResult(launch.runDir).status,'completed');
    const requests=fs.readFileSync(path.join(native.invocations[0].options.cwd,'requests.jsonl'),'utf8');
    assert.deepEqual(requests.trim().split('\n').map(line=>JSON.parse(line).method),
      ['initialize','initialized','thread/start','thread/goal/set','thread/goal/get','thread/goal/get']);
  });
