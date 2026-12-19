import {describe, expect, it, vi} from 'vitest';
import {digest} from '../orchestrator/commander-decision.js';
import {activityProgressOf} from '../lib/notion-activity-progress.js';
import {pushQiumiStatus} from '../notion-gtd-sync.js';

function completedTask(keys) {
  const task_id = 'task', run_id = 'run';
  const contract = {activities: keys.map(key => ({key}))};
  const frozen = {task_id, run_id, contract};
  const definition_sha256 = digest(frozen);
  const verifier_sha256 = 'd'.repeat(64);
  const evidence = [{ref: 'record:42'}];
  const workflow_result = {task_id, run_id, status: 'completed', summary: '已保存并读回记录', evidence};
  const workflow_verification = {definition_sha256, verifier_sha256, result_sha256: digest(workflow_result), evidence};
  const foundation_result = {task_id, run_id, status: 'agent_exited', workflow_result, workflow_verification,
    agent_process: {exit_code: 0, transcript_path: '/record/events.jsonl'}};
  return {id: task_id, status: 'completed', workflow_activities: keys.map(id => ({id, label: id})),
    result: {foundation_runner: {run_id, task_id, execution_mode: 'native-parent', result_verifier_sha256: verifier_sha256,
      run: {...frozen, definition_sha256}}, foundation_result,
    foundation_reconciliation: {run_id, dbos_workflow_id: 'commander-foundation:run', dbos_status: 'SUCCESS',
      status: 'completed', definition_sha256, result_sha256: digest(foundation_result)}}};
}
describe('原生 Workflow 的 Notion 进度', () => {
  it.each([['first'], ['a','b','c']].map(keys=>[keys]))('原运行独立验收后按冻结活动总数显示完成 %j', keys => {
    expect(activityProgressOf(completedTask(keys))).toContain(`100% · ${keys.length}/${keys.length} 已完成`);
  });
  it.each([
    task => {task.status = 'blocked';},
    task => {delete task.result.foundation_result.workflow_verification;},
    task => {task.result.foundation_runner.run_id = 'other';},
    task => {task.result.foundation_runner.task_id = 'other';},
    task => {task.result.foundation_runner.result_verifier_sha256 = 'a'.repeat(64);},
    task => {task.result.foundation_reconciliation.definition_sha256 = 'other';},
    task => {task.result.foundation_reconciliation.result_sha256 = 'other';},
    task => {task.result.foundation_reconciliation.dbos_workflow_id = 'other';},
    task => {task.result.foundation_runner.run.contract.activities.reverse();},
    task => {task.workflow_activities.reverse();},
    task => {task.result.foundation_result.workflow_result.summary = 'changed';
      task.result.foundation_reconciliation.result_sha256 = digest(task.result.foundation_result);},
  ])('身份或验收不完整时保留原活动进度', mutate => {
    const task = completedTask(['a','b']);
    task.result.activity_events = [{id:'a',action:'pass'}];
    mutate(task);
    expect(activityProgressOf(task)).toContain('50%');
  });
  it('中英文任务正文显示同一进度和通过验收的业务摘要', async () => {
    const task = {...completedTask(['first']), title:'采集', zh_page_id:'zh', en_page_id:'en'};
    const blocks = new Map();
    const notionReq = async (_token, route, method, payload) => {
      if (route === '/pages/zh' && method === 'GET') return {properties:{状态:{status:{name:'进行中'}}}};
      for (const id of ['zh','en']) {
        if (route === '/blocks/'+id+'/children' && method === 'PATCH') blocks.set(id,{...payload.children[0],id:'block-'+id});
        if (route.startsWith('/blocks/'+id+'/children?')) return {has_more:false,results:blocks.has(id)?[blocks.get(id)]:[]};
        if (route.startsWith('/blocks/block-'+id+'/children?')) return {has_more:false,results:blocks.get(id).toggle.children};
      }
      return {};
    };
    const query = vi.fn().mockResolvedValueOnce({rows:[task]}).mockResolvedValue({rows:[]});
    await pushQiumiStatus({query},'test',{notionReq});
    const summaries = [...blocks.values()].map(block=>JSON.parse(block.toggle.children.at(-1).paragraph.rich_text[0].text.content).summary);
    expect(summaries).toEqual(Array(2).fill('██████████ 100% · 1/1 已完成\n已保存并读回记录'));
  });
});
