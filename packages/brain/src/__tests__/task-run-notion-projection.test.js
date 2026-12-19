/**
 * [BEHAVIOR] task_runs → Notion 投影面 pushTaskRuns（链 bf5088a3 棒1 PR B，任务 66db3dfb）。
 *
 * 血管注册制：库必须在 notion_projection_map 登记为 push+active 才推；未登记（Notion「Runs」库尚未建）
 * → 整个投影 flag-off 安全跳过，不查 task_runs、不打 Notion。
 * DB 为真相源：Notion 失败只记日志，不抛、不反向改 run 状态。
 * 缺列即补（复用 ops-notion-schema 的幂等补列模式）：Notion 缺列会 400，推送前先补。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mockNotionReq = vi.fn();
vi.mock('../db.js', () => ({ default: { query: vi.fn() } }));
vi.mock('../recurring-notion-sync.js', () => ({
  notionReq: (...a) => mockNotionReq(...a),
  getToken: () => 'fake-token',
}));
vi.mock('../work-routing-store.js', () => ({ createRoutedTask: vi.fn() }));

const BRAIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const RUN = {
  id: 'run-row-1',
  task_id: '22222222-2222-4222-8222-222222222222',
  run_id: 'notion-abc-1',
  status: 'success',
  started_at: '2026-09-25T02:00:00.000Z',
  ended_at: '2026-09-25T02:30:00.000Z',
  context: { source: 'ssh-workflow', machine: 'xian-mac-m4', wf_id: 'JinoHarvestDirect' },
  result: { exit_code: 0, artifacts: ['pr:1', 'cos://harvest/a.csv'] },
  error_message: null,
  notion_id: null,
  notion_digest: null,
  task_title: '[run] 金诺采收·直驾@xian-mac-m4',
};

function makePool({ registered }) {
  const calls = [];
  const pool = {
    calls,
    query: vi.fn(async (sql, params) => {
      const text = String(sql);
      calls.push({ sql: text, params });
      if (text.includes('pg_try_advisory_lock')) return { rows: [{locked:true}] };
      if (text.includes('pg_advisory_unlock')) return { rows: [{unlocked:true}] };
      if (text.startsWith('SELECT id FROM task_runs')) return { rows: [{id:RUN.id}] };
      if (/FROM notion_projection_map/.test(text)) {
        return { rows: registered ? [{ notion_db_id: 'db-runs' }] : [] };
      }
      if (/FROM task_runs r/.test(text)) return { rows: [RUN] };
      return { rows: [] };
    }),
  };
  pool.connect=async()=>({query:pool.query,release:()=>{}});
  return pool;
}

beforeEach(() => {
  mockNotionReq.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('buildTaskRunNotionProperties — 开始/结束/exit/产物全在投影里', () => {
  it('完整 run：Name/Status/Source/TaskId/RunId/StartedAt/EndedAt/ExitCode/Artifacts/Minutes', async () => {
    const { buildTaskRunNotionProperties } = await import('../notion-push-sync.js');
    const p = buildTaskRunNotionProperties(RUN);
    expect(p.Name.title[0].text.content).toContain('金诺采收');
    expect(p.Status.select.name).toBe('success');
    expect(p.Source.select.name).toBe('ssh-workflow');
    expect(JSON.stringify(p.RunId)).toContain('notion-abc-1');
    expect(JSON.stringify(p.TaskId)).toContain(RUN.task_id);
    expect(p.StartedAt.date.start).toBe('2026-09-25T02:00:00.000Z');
    expect(p.EndedAt.date.start).toBe('2026-09-25T02:30:00.000Z');
    expect(p.ExitCode.number).toBe(0);
    expect(JSON.stringify(p.Artifacts)).toContain('cos://harvest/a.csv');
    expect(p.Minutes.number).toBe(30);
  });

  it('running 行不编造结束/exit/耗时（无 EndedAt / ExitCode / Minutes 键）', async () => {
    const { buildTaskRunNotionProperties } = await import('../notion-push-sync.js');
    const p = buildTaskRunNotionProperties({
      ...RUN, status: 'running', ended_at: null, result: {}, context: { source: 'executor' },
    });
    expect(p.Status.select.name).toBe('running');
    expect('EndedAt' in p).toBe(false);
    expect('ExitCode' in p).toBe(false);
    expect('Minutes' in p).toBe(false);
  });

  it('失败行带错误摘要', async () => {
    const { buildTaskRunNotionProperties } = await import('../notion-push-sync.js');
    const p = buildTaskRunNotionProperties({ ...RUN, status: 'failed', error_message: 'openclaw_agent_exit_2' });
    expect(JSON.stringify(p.Error)).toContain('openclaw_agent_exit_2');
  });
});

describe('pushTaskRuns — 注册表 flag + 缺列即补 + fail-open', () => {
  it('库未登记（pending_vessel 占位）→ 安全跳过：不查 task_runs、不打 Notion', async () => {
    const { pushTaskRunsForTest } = await import('../notion-push-sync.js');
    const pool = makePool({ registered: false });
    await pushTaskRunsForTest(pool, 'fake-token');
    expect(mockNotionReq).not.toHaveBeenCalled();
    expect(pool.calls.some((c) => /FROM task_runs/.test(c.sql))).toBe(false);
  });

  it('库已登记：先补缺列，再 POST 建页（parent=登记库），回写 notion_id/指纹', async () => {
    const { pushTaskRunsForTest } = await import('../notion-push-sync.js');
    const pool = makePool({ registered: true });
    mockNotionReq.mockImplementation(async (token, p, method) => {
      if (p === '/databases/db-runs' && method === 'GET') return { properties: { Name: { type: 'title' } } };
      if (p === '/pages' && method === 'POST') return { id: 'notion-page-1' };
      return {};
    });
    await pushTaskRunsForTest(pool, 'fake-token');

    const patchDb = mockNotionReq.mock.calls.find((c) => c[1] === '/databases/db-runs' && c[2] === 'PATCH');
    expect(patchDb).toBeTruthy();
    const added = Object.keys(patchDb[3].properties);
    expect(added).toEqual(expect.arrayContaining(['RunId', 'ExitCode', 'Artifacts', 'StartedAt', 'EndedAt', 'Status']));
    expect(added).not.toContain('Name'); // 已有列绝不重发（免覆盖人工调整）

    const post = mockNotionReq.mock.calls.find((c) => c[1] === '/pages' && c[2] === 'POST');
    expect(post[3].parent.database_id).toBe('db-runs');
    expect(post[3].properties.ExitCode.number).toBe(0);
    const writeBack = pool.calls.find((c) => /UPDATE task_runs SET notion_id/.test(c.sql));
    expect(writeBack.params).toContain('notion-page-1');
  });

  it('DB 为真相源：Notion 推送失败不抛、不改 run 状态，只回写记账列失败也不影响', async () => {
    const { pushTaskRunsForTest } = await import('../notion-push-sync.js');
    const pool = makePool({ registered: true });
    mockNotionReq.mockImplementation(async (token, p, method) => {
      if (method === 'GET') return { properties: {} };
      if (p === '/pages') throw new Error('Notion 500');
      return {};
    });
    await expect(pushTaskRunsForTest(pool, 'fake-token')).resolves.not.toThrow();
    expect(pool.calls.some((c) => /SET status|status\s*=/.test(c.sql) && /task_runs/.test(c.sql))).toBe(false);
  });
});

describe('接线钉子', () => {
  const src = readFileSync(path.join(BRAIN_ROOT, 'src/notion-push-sync.js'), 'utf8');
  it('runNotionPushSync 与运行舱专用入口 runOpsNotionPush 都调用 pushTaskRuns（吞错，不连坐）', () => {
    expect(src).toMatch(/async function pushTaskRuns\(pool, token\)/);
    expect(src).toMatch(/await pushTaskRuns\(pool, token\)/);
    const wired = src.match(/await pushTaskRunsSafe\(pool, token\)/g) || [];
    expect(wired.length).toBeGreaterThanOrEqual(2); // runNotionPushSync + runOpsNotionPush
  });
  it('投影读 task_runs 只 SELECT（写口唯一在 lib/task-run.js）', () => {
    expect(src).not.toMatch(/INSERT\s+INTO\s+task_runs/i);
    expect(src).not.toMatch(/UPDATE\s+task_runs/i);
  });
});

describe('Workflow真实关系与历史版本',()=>{
 it('Notion 来源的底座运行使用固定来源页，身份冲突时不关联其他页',async()=>{
  const {foundationTaskRunPageId,NOTION_TASKS_DB}=await import('../notion-push-sync.js');
  const page='11111111-1111-4111-8111-111111111111';
  const row={...RUN,task_type:'workflow_dispatch',task_page_id:null,task_tenant_id:'tenant',
   context:{source:'commander-foundation',workflow_key:'flow'},
   task_payload:{source:'notion_foundation',commander_protocol:'commander-foundation-v1',workflow_key:'flow',tenant_id:'tenant',notion_page_id:page,foundation_request:{source_id:'foundation:notion:'+page}}};
  expect(foundationTaskRunPageId(row,NOTION_TASKS_DB)).toBe(page);
  for(const bad of [{task_page_id:'22222222-2222-4222-8222-222222222222'},{task_tenant_id:'other'},
   {context:{source:'commander-foundation',workflow_key:'other'}}])
   expect(foundationTaskRunPageId({...row,...bad},NOTION_TASKS_DB)).toBeNull();
  expect(foundationTaskRunPageId(row,'33333333-3333-4333-8333-333333333333')).toBeNull();
 });
 it('已配置任务关系但任务页消失时明确清除旧关联',async()=>{
  const {buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
  const p=buildTaskRunNotionProperties({...RUN,task_page_id:null,task_relation_configured:true});
  expect(p.Task.relation).toEqual([]);
  expect(buildTaskRunNotionProperties({...RUN,task_page_id:null,task_relation_configured:false})).not.toHaveProperty('Task');
 });
 it('关联真正Workflow/Task页，deferred与transport success分开，旧版本不伪造',async()=>{
  const {buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
  const p=buildTaskRunNotionProperties({...RUN,workflow_page_id:'workflow-page',task_page_id:'task-page',
   script:{run_id:RUN.run_id,stdout:'{"status":"deferred","serial":"phone-1","source_revision":"old-sha"}'},
   context:{...RUN.context,attempt:2,workflow_snapshot:{batch_task_id:'batch'}}});
  expect(p.Workflow.relation).toEqual([{id:'workflow-page'}]);expect(p.Task.relation).toEqual([{id:'task-page'}]);
  expect(p['业务状态'].select.name).toBe('deferred');expect(p.Status.select.name).toBe('success');
  expect(JSON.stringify(p['流程版本'])).toContain('未知');expect(JSON.stringify(p['源码版本'])).toContain('old-sha');
  expect(JSON.stringify(p['设备'])).toContain('phone-1');expect(JSON.stringify(p['批次任务'])).toContain('batch');expect(p['尝试'].number).toBe(2);
 });
 it('最新任务回执不会污染旧尝试，冻结版本优先',async()=>{
  const {buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
  const p=buildTaskRunNotionProperties({...RUN,script:{run_id:'new-run',stdout:'{"status":"deferred","source_revision":"new-sha"}'},
    context:{workflow_snapshot:{workflow_version:'0.1.0',source_revision:'frozen-sha'}}});
  expect(p['业务状态'].select.name).toBe('success');expect(JSON.stringify(p['源码版本'])).toContain('frozen-sha');expect(JSON.stringify(p['流程版本'])).toContain('0.1.0');
 });
 it('关联Workflow的已同步行仍轮转核对，按真实目录读取关系目标',async()=>{
  const {pushTaskRunsForTest}=await import('../notion-push-sync.js');
  mockNotionReq.mockResolvedValue({properties:{}});
  const pool=makePool({registered:true});await pushTaskRunsForTest(pool,'fake-token');
  const sql=pool.calls.find(c=>/FROM task_runs r/.test(c.sql)).sql;
  expect(sql).toContain('projection_links');expect(sql).toContain('notion-directory');expect(sql).toContain('notion_synced_at ASC');
  expect(pool.calls.some(c=>/FROM projection_targets/.test(c.sql))).toBe(true);
  expect(pool.calls.some(c=>/title = 'Tasks'/.test(c.sql))).toBe(true);
 });
});

it('Run关系schema使用正式库，保留已有错误目标并停止推送',async()=>{
 const {pushTaskRunsForTest}=await import('../notion-push-sync.js');
 const calls=[];const pool={query:vi.fn(async(sql,params)=>{
  calls.push({sql:String(sql),params});if(String(sql).includes('FROM projection_targets'))return {rows:[{config:{dbs:{workflows:'wf-db'}}}]};
  if(String(sql).includes("title = 'Tasks'"))return {rows:[{notion_db_id:'tasks-db'}]};
  if(String(sql).includes('FROM notion_projection_map'))return {rows:[{notion_db_id:'db-runs'}]};
  if(String(sql).includes('FROM task_runs r'))return {rows:[RUN]};return {rows:[]};
 })};
 mockNotionReq.mockImplementation(async(_t,p,method)=>{
  if(method==='GET')return {properties:{Workflow:{type:'relation',relation:{database_id:'wrong-db'}}}};
  return {};
 });
 await pushTaskRunsForTest(pool,'t');
 expect(mockNotionReq.mock.calls.some(c=>c[1]==='/pages')).toBe(false);
 expect(calls.some(c=>c.sql.includes('FROM task_runs r'))).toBe(false);
});
it('Run Error优先同身份结构化具体失败，成功不显示失败详情',async()=>{
 const {buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
 const row={...RUN,status:'failed',error_message:'script_exit_255',result:{exit_code:255,business_receipt:{status:'failed',failure:{stage:'adb_connect',code:'ADB_UNREACHABLE',message:'device offline',evidence:['host:/tmp/probe.json']}}}};
 const content=buildTaskRunNotionProperties(row).Error.rich_text.map(t=>t.text.content).join('');
 expect(content).toContain('adb_connect');expect(content).toContain('ADB_UNREACHABLE');expect(content).toContain('device offline');expect(content).toContain('host:/tmp/probe.json');
 expect(buildTaskRunNotionProperties({...row,status:'success',error_message:null,result:{business_receipt:{status:'completed',failure:row.result.business_receipt.failure}}})).not.toHaveProperty('Error');
});
it.each(['device unauthorized','device offline','device not found'])('Run Error直接展示ADB具体诊断 %s 和执行上下文',async diagnostic=>{
 const {buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
 const failure={stage:'adb_preflight',code:'ADB_CONNECT_FAILED',message:'ADB无法连接设备',host:'xian-m4',exit_code:1,
  timeout_sec:30,error_type:'CalledProcessError',truncated:false,stderr:diagnostic,stdout:'must-not-prefer-stdout'};
 const row={...RUN,status:'failed',result:{business_receipt:{status:'failed',failure}}};
 const text=buildTaskRunNotionProperties(row).Error.rich_text.map(t=>t.text.content).join('');
 for(const part of [diagnostic,'host=xian-m4','exit_code=1','timeout_sec=30','CalledProcessError','truncated=false'])expect(text).toContain(part);
 expect(text).not.toContain('must-not-prefer-stdout');
});
it('Run Error无stderr时回退stdout，诊断脱敏限长并明确摘要截断，原账不改变',async()=>{
 const {buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
 const failure={stage:'ssh',code:'REMOTE_FAILED',message:'远端步骤失败 '+ 'm'.repeat(1000),host:'xian-m4',exit_code:255,
  stdout:'Connection refused token=fake-secret '+ 'd'.repeat(2000),evidence:Array.from({length:10},()=>'/proof/'+ 'p'.repeat(490)),truncated:false};
 const row={...RUN,status:'failed',result:{business_receipt:{status:'failed',failure}}};
 const before=JSON.stringify(row),text=buildTaskRunNotionProperties(row).Error.rich_text.map(t=>t.text.content).join('');
 expect(text).toContain('stdout: Connection refused');expect(text).not.toContain('fake-secret');
 expect(text).toContain('host=xian-m4');expect(text).toContain('exit_code=255');expect(text).toContain('truncated=true');
 expect(text.length).toBeLessThanOrEqual(1900);expect(JSON.stringify(row)).toBe(before);
});
it.each(['failed','timeout'])('历史%s无失败证据时Error明确未知，旧运输错误保留且不猜ADB',async status=>{
 const {buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
 for(const error_message of [null,'script_exit_255']){
  const p=buildTaskRunNotionProperties({...RUN,status,error_message,result:{exit_code:255}});
  const text=p.Error?.rich_text.map(t=>t.text.content).join('');
  expect(text).toContain('具体原因未知（该次运行未保存失败证据）');expect(text).not.toContain('ADB');
  if(error_message)expect(text).toContain(error_message);
 }
});

it('Run来源正文区分四类SHA，旧来源属性和定义UUID/版本保留，旧Run明确未知',async()=>{
 const {buildTaskRunNotionBodyBlock,buildTaskRunNotionProperties}=await import('../notion-push-sync.js');
 expect(buildTaskRunNotionBodyBlock).toBeTypeOf('function');
 const row={...RUN,definition_version:{id:'fixed-definition-id',version:'1.2.3',source_commit:'D-binding'},context:{workflow_snapshot:{source_revision:'4f-original',entry_source_revision:'f38-entry',phone_source_revision:'4f-phone',control_source_revision:'f38-control',definition_source_revision:'D-definition'}}};
 const text=JSON.stringify(buildTaskRunNotionBodyBlock(row));
 for(const line of ['执行入口源码：f38-entry','手机执行源码：4f-phone','控制器源码：f38-control','定义来源：D-definition','fixed-definition-id','1.2.3'])expect(text).toContain(line);
 expect(JSON.stringify(buildTaskRunNotionProperties(row)['源码版本'])).toContain('4f-original');
 const old=JSON.stringify(buildTaskRunNotionBodyBlock({...RUN,workflow:{source_revision:'current-not-for-old'},result:{business_receipt:{control_source_revision:'receipt-only-not-frozen'}}}));
 for(const role of ['执行入口源码','手机执行源码','控制器源码','定义来源'])expect(old).toContain(`${role}：未知`);
 expect(old).not.toContain('current-not-for-old');expect(old).not.toContain('receipt-only-not-frozen');
});
it('底座运行记录展示本次摘要及交件，脱敏并拒绝错绑结果',async()=>{
 const {buildTaskRunNotionBodyBlock}=await import('../notion-push-sync.js');
 const receipt={task_id:RUN.task_id,run_id:RUN.run_id,status:'completed',summary:'摘要完成',
  evidence:[{ref:'report:1'}],deliveries:[{activity_key:'report',outputs:{text:'生成报告',api_key:'fixture-secret'}}]};
 const page='11111111-1111-4111-8111-111111111111';
 const row={...RUN,task_tenant_id:'tenant',task_page_id:null,context:{source:'commander-foundation',workflow_key:'flow'},
  task_payload:{source:'notion_foundation',commander_protocol:'commander-foundation-v1',workflow_key:'flow',tenant_id:'tenant',notion_page_id:page,foundation_request:{source_id:'foundation:notion:'+page}},
  result:{foundation_result:{workflow_result:receipt}}};
 const text=JSON.stringify(buildTaskRunNotionBodyBlock(row));
 expect(text).toContain('摘要完成');expect(text).toContain('生成报告');expect(text).toContain('report:1');
 expect(text).not.toContain('fixture-secret');
 expect(JSON.stringify(buildTaskRunNotionBodyBlock({...row,result:{foundation_result:{workflow_result:{...receipt,run_id:'other-run'}}}}))).not.toContain('生成报告');
 expect(JSON.stringify(buildTaskRunNotionBodyBlock({...row,task_tenant_id:'other'}))).not.toContain('生成报告');
 expect(JSON.stringify(buildTaskRunNotionBodyBlock({...row,task_payload:{source:'other'}}))).not.toContain('生成报告');
});
it('Activity 模式运行记录展示本次独立验收的交件或失败原因，并拒绝错绑与脱敏',async()=>{
 const {buildTaskRunNotionBodyBlock}=await import('../notion-push-sync.js');
 const page='11111111-1111-4111-8111-111111111111';
 const row={...RUN,task_tenant_id:'tenant',task_page_id:null,context:{source:'commander-foundation',workflow_key:'flow'},
  task_payload:{source:'notion_foundation',commander_protocol:'commander-foundation-v1',workflow_key:'flow',tenant_id:'tenant',notion_page_id:page,foundation_request:{source_id:'foundation:notion:'+page}}};
 const result={task_id:RUN.task_id,run_id:RUN.run_id,status:'completed',business_pass:true,outputs:{report:'真实交件',api_key:'fixture-secret'},
  receipts:[{activity_key:'report',outputs:{report:'真实交件'},evidence:['artifact:report']}]};
 const render=value=>JSON.stringify(buildTaskRunNotionBodyBlock({...row,result:{foundation_result:value}}));
 expect(render(result)).toContain('真实交件');expect(render(result)).toContain('artifact:report');expect(render(result)).not.toContain('fixture-secret');
 expect(render({...result,run_id:'another'})).not.toContain('真实交件');expect(render({...result,business_pass:false})).not.toContain('真实交件');
 expect(render({task_id:RUN.task_id,run_id:RUN.run_id,status:'needs_review',reason:'独立检查未通过',receipts:[]})).toContain('独立检查未通过');
});
it('正式Run推送也同步已有页来源正文，保人工块且幂等唯一',async()=>{
 const {pushTaskRunsForTest}=await import('../notion-push-sync.js');
 const pool=makePool({registered:true});
 const blocks=[{id:'human',type:'paragraph',paragraph:{rich_text:[{text:{content:'人工备注'}}]}}];let next=0;
 mockNotionReq.mockImplementation(async(_t,path,method,body)=>{
  if(path==='/databases/db-runs'&&method==='GET')return {properties:{}};
  if(path==='/pages'&&method==='POST')return {id:'existing-run-page'};
  if(path.startsWith('/blocks/')&&method==='GET'){
   const id=path.split('/')[2];return {results:id==='existing-run-page'?blocks:blocks.find(b=>b.id===id)?.toggle.children||[],has_more:false};
  }
  if(path==='/blocks/existing-run-page/children'&&method==='PATCH'){
   const block={...structuredClone(body.children[0]),id:`machine-${++next}`};blocks.push(block);return {results:[block]};
  }
  if(path.startsWith('/blocks/')&&method==='DELETE'){blocks.splice(blocks.findIndex(b=>b.id===path.split('/')[2]),1);return {};}
  return {};
 });
 await pushTaskRunsForTest(pool,'fake-token');
 expect(blocks).toHaveLength(2);expect(JSON.stringify(blocks)).toContain('执行入口源码');
 await pushTaskRunsForTest(pool,'fake-token');
 expect(blocks).toHaveLength(2);expect(blocks[0].id).toBe('human');expect(next).toBe(1);
 const stale=structuredClone(blocks[1]);stale.id='stale-owned';stale.toggle.children[0].paragraph.rich_text=[{text:{content:'过时源码'}}];blocks.push(stale);
 await pushTaskRunsForTest(pool,'fake-token');
 expect(blocks).toHaveLength(2);expect(blocks[0].id).toBe('human');expect(next).toBe(1);
 expect(mockNotionReq.mock.calls.some(c=>c[1]==='/blocks/stale-owned'&&c[2]==='DELETE')).toBe(true);
});

describe('主子 Agent 运行页', () => {
  it('新建和变动排在已同步的历史关联核对之前，仍按上轮同步时间轮转', async () => {
    const { pushTaskRunsForTest } = await import('../notion-push-sync.js');
    mockNotionReq.mockResolvedValue({ properties: {} });
    const pool = makePool({ registered: true });
    await pushTaskRunsForTest(pool, 'fake-token');
    const sql = pool.calls.find(c => /FROM task_runs r/.test(c.sql)).sql.replace(/\s+/g, ' ');
    expect(sql).toContain('ORDER BY (r.notion_id IS NULL OR r.notion_synced_at IS NULL OR r.updated_at > r.notion_synced_at) DESC NULLS LAST, r.notion_synced_at ASC NULLS FIRST');
    expect(sql).toContain('OR pl.external_id IS NOT NULL');
  });

  it('正文区分主 Agent 和同一步多次尝试，列出北京时间和用量，缓存不重复加，隐藏会话身份', async () => {
    const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
    const session = { thread_id: 'private-session-id', activity_id: 'scan', attempt: 1,
      started_at: '2026-12-14T15:59:59.012Z', ended_at: '2026-12-14T16:00:01.023Z',
      duration_ms: 2011, status: 'completed', outcome: 'fail', model: 'agent-sub',
      tokens_in: 120, cached_tokens: 100, tokens_out: 7, extra: 'private-agent-output' };
    const block = buildTaskRunNotionBodyBlock({ ...RUN, result: { agent_sessions: [
      { ...session, activity_id: null, model: 'agent-main', status: 'aborted', outcome: 'blocked' },
      session, { ...session, attempt: 2, outcome: 'delivered' },
    ] } });
    const text = JSON.stringify(block);
    for (const item of ['主 Agent', 'agent-main', '受阻', 'scan · 第 1 次', '失败', 'scan · 第 2 次',
      '已交付', 'agent-sub', '北京时间', '2026-12-14 23:59:59.012', '2026-12-15 00:00:01.023',
      '2.011 秒', 'Token 127', '输入 120', '缓存 100', '输出 7']) expect(text).toContain(item);
    expect(text).not.toMatch(/private-session-id|private-agent-output|Token 227/);
  });

  it('未知不算成零，长流程末步仍可见，单片文本符合 Notion 上限', async () => {
    const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
    const sessions = Array.from({ length: 120 }, (_, i) => ({ activity_id: 'step-' + i, attempt: 1,
      started_at: null, ended_at: null, duration_ms: null, model: null, outcome: 'unknown',
      status: 'unknown', tokens_in: null, tokens_out: 0, cached_tokens: null }));
    const block = buildTaskRunNotionBodyBlock({ ...RUN, result: { agent_sessions: sessions } });
    const text = JSON.stringify(block);
    expect(text).toContain('step-119');
    expect(text).toContain('Token 未知');
    expect(text).toContain('输出 0');
    expect(text).not.toMatch(/1970-01-01|Invalid Date|Token 0/);
    expect(block.toggle.children.length).toBeLessThanOrEqual(100);
    for (const child of block.toggle.children) {
      const pieces = child[child.type].rich_text;
      expect(pieces.length).toBeLessThanOrEqual(100);
      for (const piece of pieces) expect(piece.text.content.length).toBeLessThanOrEqual(2000);
    }
  });
});

it('底座运行冻结任务、租户和来源页，后续同时改载荷和来源标识也不能改绑旧交件',async()=>{
 const {foundationTaskRunPageId,NOTION_TASKS_DB,buildTaskRunNotionBodyBlock}=await import('../notion-push-sync.js');
 const page='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
 const payload=id=>({source:'notion_foundation',commander_protocol:'commander-foundation-v1',workflow_key:'flow',
  tenant_id:'tenant',notion_page_id:id,foundation_request:{source_id:'foundation:notion:'+id}});
 const snapshot={task_id:RUN.task_id,tenant_id:'tenant',notion_page_id:page};
 const row={...RUN,task_tenant_id:'tenant',task_page_id:null,task_payload:payload(page),
  context:{source:'commander-foundation',workflow_key:'flow',foundation_notion:snapshot},
  result:{foundation_result:{workflow_result:{task_id:RUN.task_id,run_id:RUN.run_id,status:'completed',summary:'旧任务交件'}}}};
 expect(foundationTaskRunPageId(row,NOTION_TASKS_DB)).toBe(page);
 expect(JSON.stringify(buildTaskRunNotionBodyBlock(row))).toContain('旧任务交件');
 for(const patch of [{task_payload:payload(other)},{task_id:'other-task'},
  {task_tenant_id:'other',task_payload:{...payload(page),tenant_id:'other'}},
  {task_page_id:other,task_payload:{source:'other'}},{context:{...row.context,foundation_notion:null}}]){
  const changed={...row,...patch};
  expect(foundationTaskRunPageId(changed,NOTION_TASKS_DB)).toBeNull();
  expect(JSON.stringify(buildTaskRunNotionBodyBlock(changed))).not.toContain('旧任务交件');
 }
});
