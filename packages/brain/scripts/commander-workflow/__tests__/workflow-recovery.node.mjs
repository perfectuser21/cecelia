import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';
import {readWorkflowResult,readRunReview} from '../workflow-result.mjs';

export function recoveryTests(fixture,nativeFixture) {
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
}
