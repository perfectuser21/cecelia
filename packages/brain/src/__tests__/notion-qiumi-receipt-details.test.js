import {digest} from '../orchestrator/commander-decision.js';
import { describe, expect, it, vi } from 'vitest';
import { pushQiumiStatus, PUSH_QIUMI_QUERY } from '../notion-gtd-sync.js';

describe('员工任务阻断回执', () => {
  it('运行中派发结果不确定，员工能看到正在查询原运行而非空结果', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{
      id: 'task', status: 'in_progress', zh_page_id: 'zh', en_page_id: null,
      result: { dispatch_uncertain: { message: '派发未确认，正在查询原运行 qiumi-fixed-run' } },
      receipt_fingerprint: 'unknown-snapshot',
    }] }).mockResolvedValue({ rows: [] });
    const notionReq = vi.fn().mockResolvedValue({ properties: { 状态: { status: { name: '进行中' } } } });
    await pushQiumiStatus({ query }, 'tok', { notionReq });
    const patch = notionReq.mock.calls.find((c) => c[2] === 'PATCH')[3];
    expect(patch.properties['OpenClaw结果']?.rich_text[0].text.content).toContain('正在查询原运行');
  });
  it.each([
    ['手机 USB 离线', '手机 USB 离线'],
    [{ message: '微信未登录' }, '微信未登录'],
    [{ reason: 'device_offline' }, 'device_offline'],
    [null, 'device_busy'],
    [{ summary: '另一任务持锁' }, '另一任务持锁'],
    [{ candidates: ['小蓝', '小黄'] }, 'device_busy'],
  ])('error_message 为空仍显示具体 detail/reason：%j', async (detail, expected) => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{
      id: 'task', status: 'blocked', error_message: null, blocked_reason: 'device_busy', blocked_detail: detail,
      zh_page_id: 'zh', en_page_id: null, receipt_fingerprint: 'snapshot-fingerprint',
    }] }).mockResolvedValue({ rows: [] });
    const notionReq = vi.fn().mockResolvedValue({ properties: { 状态: { status: { name: '进行中' } } } });
    await pushQiumiStatus({ query }, 'tok', { notionReq });
    const patch = notionReq.mock.calls.find((c) => c[2] === 'PATCH')[3];
    expect(patch.properties['OpenClaw结果'].rich_text[0].text.content).toBe(`[受阻: ${expected}]`);
    expect(patch.properties['状态'].status.name).toBe('受阻');
  });

  it('同状态原因、结果和人控反馈更新能被查询；普通投影记账不触发重推', () => {
    expect(PUSH_QIUMI_QUERY).toMatch(/receipt_fingerprint/);
    expect(PUSH_QIUMI_QUERY).toMatch(/qiumi_pushed_receipt/);
    expect(PUSH_QIUMI_QUERY).toMatch(/md5\(jsonb_build_array\(/);
    expect(PUSH_QIUMI_QUERY).toMatch(/blocked_detail/);
    const fingerprint = PUSH_QIUMI_QUERY.match(/md5\(jsonb_build_array\([\s\S]*?\)::text\)/)?.[0];
    expect(fingerprint).toContain("notion_props->>'qiumi_control_feedback'");
    // 只有面向人的新反馈参与内容指纹，已推状态/指纹/hold等投影记账不应自激重推。
    expect(fingerprint.replace("notion_props->>'qiumi_control_feedback'", '')).not.toMatch(/updated_at|notion_props/);
  });

  it.each([['阻塞', false, '阻塞'], ['进行中', true, null]])('人工 hold 和归档页都保存当前指纹：%s archived=%s', async (status, archived, hold) => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{
      id: 'task', status: 'blocked', zh_page_id: 'zh', en_page_id: null, receipt_fingerprint: 'same-content',
    }] }).mockResolvedValue({ rows: [] });
    const notionReq = vi.fn().mockResolvedValue({ archived, properties: { 状态: { status: { name: status } } } });
    const result = await pushQiumiStatus({ query }, 'tok', { notionReq });
    expect(notionReq.mock.calls.some((call) => call[2] === 'PATCH')).toBe(false);
    expect(query.mock.calls.at(-1)[1]).toEqual(['task', 'blocked', 'same-content', hold]);
    expect(hold ? result.skippedHuman : result.skippedGone).toBe(1);
    if (!hold) expect(query.mock.calls.at(-1)[0]).toContain("- 'qiumi_human_hold'");
  });

  it('只保存查询时的指纹，推送中产生新结果会在下轮重推', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{
      id: 'task', status: 'completed_no_pr', result: { summary: '读取作品21个' },
      zh_page_id: 'zh', en_page_id: null, receipt_fingerprint: 'old-snapshot',
    }] }).mockResolvedValue({ rows: [] });
    const notionReq = vi.fn().mockResolvedValue({ properties: { 状态: { status: { name: '进行中' } } } });
    await pushQiumiStatus({ query }, 'tok', { notionReq });
    const stamp = query.mock.calls.at(-1);
    expect(stamp[0]).toMatch(/qiumi_pushed_receipt/);
    expect(stamp[1]).toContain('old-snapshot');
  });
});

function blockedRun(){
 const diagnostic={code:'device_preflight_reconnect_failed',activity_key:'preflight',action_id:'a'.repeat(64),receipt_sha256:'b'.repeat(64)};
 const result={task_id:'task',run_id:'run',status:'needs_review',diagnostic};
 return {id:'task',status:'blocked',blocked_reason:'foundation_needs_review',blocked_detail:{reason:'commander_activity_unverified',run_id:'run',diagnostic},
   result:{foundation_reconciliation:{run_id:'run',status:'blocked',dbos_status:'SUCCESS',result_sha256:digest(result)},foundation_result:result}};
}

it.each([true,false])('当前原运行的预检断线原因写入同值进度；覆盖配对与英文单页 %s',async paired=>{
 const {pushQiumiStatus}=await import('../notion-gtd-sync.js');
 const ZH='11111111-2222-3333-4444-555555555555',EN='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
 const row={...blockedRun(),title:'设备预检',source:'notion_foundation',zh_page_id:paired?ZH:null,en_page_id:EN,
   workflow_activities:[{id:'preflight',label:'设备预检'}],foundation_activity_actions:[]};
 const blocks=new Map(),writes=new Map();
 const req=async(_token,route,method,payload)=>{
  if(route===`/pages/${ZH}`&&method==='GET')return {properties:{状态:{status:{name:'进行中'}}}};
  if(route===`/pages/${EN}`&&method==='GET')return {properties:{Status:{status:{name:'Delegated'}}}};
  if(method==='PATCH'&&route.includes('/pages/'))writes.set(route,payload);
  for(const id of [ZH,EN]){
   if(method==='PATCH'&&route===`/blocks/${id}/children`){blocks.set(id,{...payload.children[0],id:'progress-'+id});return {};}
   if(route.startsWith(`/blocks/${id}/children?`))return {results:blocks.has(id)?[blocks.get(id)]:[],has_more:false};
   if(route.startsWith(`/blocks/progress-${id}/children?`))return {results:blocks.get(id).toggle.children,has_more:false};
  }return {};
 };
 const query=vi.fn().mockResolvedValueOnce({rows:[row]}).mockResolvedValue({rows:[]});
 expect((await pushQiumiStatus({query},'tok',{notionReq:req})).pushed).toBe(1);
 const summary=id=>JSON.parse(blocks.get(id).toggle.children.at(-1).paragraph.rich_text[0].text.content).summary;
 expect(summary(EN)).toContain('设备预检已尝试自动重连一次，仍未能验证设备连接');if(paired){
  expect(summary(ZH)).toBe(summary(EN));expect(writes.get('/pages/'+ZH).properties['OpenClaw结果'].rich_text[0].text.content).toBe(summary(EN));
 }
});


it('错运行、错原件、已恢复及任意消息保持原进度',async()=>{
 const {activityProgressOf}=await import('../lib/notion-activity-progress.js');
 const row=blockedRun(),diagnostic=row.blocked_detail.diagnostic;
 for(const entry of [{...row,status:'completed'},
   {...row,result:{...row.result,foundation_reconciliation:{...row.result.foundation_reconciliation,result_sha256:'tampered'}}},{...row,blocked_detail:{...row.blocked_detail,run_id:'another'}},
   {...row,blocked_detail:{run_id:'run',diagnostic:{...diagnostic,receipt_sha256:'c'.repeat(64)}}},
   {...row,blocked_detail:{run_id:'run',diagnostic:{...diagnostic,code:'arbitrary'}}}]){
   expect(activityProgressOf(entry)).toBe('');
 }
});

it('原生十项在第二项执行时两张 Notion 都显示相同上报进度',async()=>{
 const ZH='11111111-2222-3333-4444-555555555555',EN='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
 const row={id:'task',title:'通用原生十项',status:'in_progress',source:'notion_foundation',zh_page_id:ZH,en_page_id:EN,
   workflow_activities:Array.from({length:10},(_,index)=>({id:'step'+(index+1),label:'活动 '+(index+1)})),
   result:{activity_events:[
     {id:'step1',action:'start',source:'native_agent'},{id:'step1',action:'delivered',source:'native_agent'},
     {id:'step2',action:'start',source:'native_agent'},
   ]}};
 const blocks=new Map();
 const req=async(_token,route,method,payload)=>{
  if(route===`/pages/${ZH}`&&method==='GET')return {properties:{状态:{status:{name:'进行中'}}}};
  if(route===`/pages/${EN}`&&method==='GET')return {properties:{Status:{status:{name:'Delegated'}}}};
  for(const id of [ZH,EN]){
   if(method==='PATCH'&&route===`/blocks/${id}/children`){blocks.set(id,{...payload.children[0],id:'native-'+id});return {};}
   if(route.startsWith(`/blocks/${id}/children?`))return {results:blocks.has(id)?[blocks.get(id)]:[],has_more:false};
   if(route.startsWith(`/blocks/native-${id}/children?`))return {results:blocks.get(id).toggle.children,has_more:false};
  }
  return {};
 };
 const query=vi.fn().mockResolvedValueOnce({rows:[row]}).mockResolvedValue({rows:[]});
 expect((await pushQiumiStatus({query},'tok',{notionReq:req})).pushed).toBe(1);
 const summary=id=>JSON.parse(blocks.get(id).toggle.children.at(-1).paragraph.rich_text[0].text.content).summary;
 expect(summary(ZH)).toContain('10% · 第 2/10 项：活动 2 执行中（已交接 1/10）');
 expect(summary(EN)).toBe(summary(ZH));
 const {activityProgressOf}=await import('../lib/notion-activity-progress.js');
 const all=row.workflow_activities.flatMap(({id})=>[
   {id,action:'start',source:'native_agent'},{id,action:'delivered',source:'native_agent'},
 ]);
 expect(activityProgressOf({...row,result:{activity_events:all}})).toContain('100% · 10/10 已交接，待独立验收');
});

it('原生收尾实时可见，结束后保留失败位置，未执行项不计入交接',async()=>{
 const {activityProgressOf}=await import('../lib/notion-activity-progress.js');
 const workflow_activities=[{id:'a',label:'预检'},{id:'b',label:'处理'},{id:'c',label:'资源释放'}];
 const render=(outcome,status,finalAction)=>activityProgressOf({status,workflow_activities,result:{activity_events:[
  {id:'a',action:'start',source:'native_agent'}, {id:'a',action:outcome,source:'native_agent'},
  {id:'c',action:'start',source:'native_agent',phase:'finalize'},
  ...(finalAction?[{id:'c',action:finalAction,source:'native_agent',phase:'finalize'}]:[]),
 ]}});
 expect(render('fail','in_progress')).toContain('0% · 第 3/3 项：资源释放 执行中（已交接 0/3）');
 expect(render('fail','in_progress')).toContain('第 1/3 项：预检 失败');
 const blocked=render('fail','blocked','fail');
 expect(blocked).toContain('0% · 第 1/3 项：预检 受阻（已交接 0/3）');
 expect(blocked).toContain('第 3/3 项：资源释放 失败');
 expect(blocked).toContain('1 项未执行');
 const completed=render('delivered','completed','delivered');
 expect(completed).toContain('66% · 第 3/3 项：资源释放 已交接（已交接 2/3）');
 expect(completed).toContain('1 项未执行');
 expect(completed).not.toContain('处理 待执行');
});
