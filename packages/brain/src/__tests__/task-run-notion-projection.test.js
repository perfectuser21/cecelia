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
      if (/pg_try_advisory_lock/.test(text)) return { rows: [{ locked: true }] };
      if (/SELECT id FROM task_runs WHERE/.test(text)) return { rows: [{ id: 'run-row-1' }] };
      if (/FROM notion_projection_map/.test(text)) {
        return { rows: registered ? [{ notion_db_id: 'db-runs' }] : [] };
      }
      if (/FROM task_runs r/.test(text)) return { rows: [RUN] };
      return { rows: [] };
    }),
  };
  pool.connect = async () => ({ query: (...args) => pool.query(...args), release() {} });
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
it('Run 来源正文保留原始 Notion 页面，优先运行时冻结的来源并拒绝非页面标识',async()=>{
 const {buildTaskRunNotionBodyBlock}=await import('../notion-push-sync.js');
 const row={...RUN,task_payload:{notion_page_id:'11111111-1111-4111-8111-111111111111',notion_zh_page_id:'22222222-2222-4222-8222-222222222222'}};
 expect(JSON.stringify(buildTaskRunNotionBodyBlock(row))).toContain('https://www.notion.so/22222222222242228222222222222222');
 expect(JSON.stringify(buildTaskRunNotionBodyBlock({...row,context:{notion_source_page_id:'33333333-3333-4333-8333-333333333333'}}))).toContain('https://www.notion.so/33333333333343338333333333333333');
 expect(JSON.stringify(buildTaskRunNotionBodyBlock({...row,context:{notion_source_page_id:'https://evil.example'}}))).not.toContain('https://evil.example');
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

describe('Agent API Skill 运行正文', () => {
 const agentRun = { ...RUN, context: { source: 'agents-api-skill', notion_source_page_id: '33333333-3333-4333-8333-333333333333' },
  result: { agent_api_skill: { skill_name: '测试技能', output_text: '执行成功 token=secret-value sk-example123456789', session_id_sha256: 'hash-only', cleanup_status: 'deleted' } } };
 it('显示运行记录中的技能、输出和清理状态，保留来源页面并脱敏', async () => {
  const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
  const text = JSON.stringify(buildTaskRunNotionBodyBlock(agentRun));
  for (const value of ['测试技能', '执行成功', 'deleted', 'https://www.notion.so/33333333333343338333333333333333']) expect(text).toContain(value);
  expect(text).not.toContain('secret-value');
  expect(text).not.toContain('sk-example123456789');
  expect(text).not.toContain('hash-only');
 });
 it('失败及历史缺失字段明确标示，不取当前技能或复制异常', async () => {
  const { buildTaskRunNotionBodyBlock, buildTaskRunNotionProperties } = await import('../notion-push-sync.js');
  const row = { ...agentRun, status: 'failed', error_message: 'agent_execution_failed', result: {}, skill: { name: 'current-skill' } };
  const text = JSON.stringify(buildTaskRunNotionBodyBlock(row));
  for (const label of ['技能名：未记录', '执行输出：未记录', '清理状态：未记录']) expect(text).toContain(label);
  expect(text).not.toContain('current-skill');
  expect(JSON.stringify(buildTaskRunNotionProperties(row).Error)).toContain('agent_execution_failed');
 });
 it('完整显示长输出，在 Unicode 边界分段并脱敏', async () => {
  const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
  const output = '甲'.repeat(1999) + '😀' + '乙'.repeat(5000) + ' token=hidden sk-example123456789';
  const block = buildTaskRunNotionBodyBlock({ ...agentRun, result: { agent_api_skill: { ...agentRun.result.agent_api_skill, output_text: output } } });
  const children = block.toggle.children;
  const combined = children.map(child => child.paragraph.rich_text.map(part => part.text.content).join('')).join('');
  expect(combined).toContain(output.replace('hidden', '***').replace('sk-example123456789', '***'));
  expect(combined).not.toContain('truncated=true');
  for (const child of children) for (const part of child.paragraph.rich_text) {
   expect(part.text.content.length).toBeLessThanOrEqual(2000);
   expect(part.text.content.isWellFormed()).toBe(true);
  }
  expect(children.length).toBeLessThanOrEqual(100);
 });
 it('最大合法输出可完整展示，超限或非法 Unicode 明确标识', async () => {
  const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
  const render = output_text => buildTaskRunNotionBodyBlock({ ...agentRun, result: { agent_api_skill: { output_text } } }).toggle.children.map(c => c.paragraph.rich_text.map(t => t.text.content).join('')).join('');
  expect(render('字'.repeat(65536))).toContain('字'.repeat(65536));
  expect(render('字'.repeat(65537))).toContain('无法完整展示');
  expect(render('非法\ud800字符')).toContain('无法完整展示');
 });
 it('其他来源忽略同名数据且正文保持一致', async () => {
  const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
  expect(buildTaskRunNotionBodyBlock({ ...RUN, result: agentRun.result })).toEqual(buildTaskRunNotionBodyBlock(RUN));
 });
 it('假 Notion 对既有页更新结果，保留人工块并保持幂等', async () => {
  const { pushTaskRunsForTest } = await import('../notion-push-sync.js');
  const pool = makePool({ registered: true });
  const longRun = { ...agentRun, result: { agent_api_skill: { ...agentRun.result.agent_api_skill, output_text: '回填'.repeat(3000) + ' token=secret-value' } } };
  const query = pool.query;
  pool.query = vi.fn(async (sql, params) => /FROM task_runs r/.test(String(sql)) ? { rows: [{ ...longRun, notion_id: 'agent-page' }] } : query(sql, params));
  const blocks = [{ id: 'human', type: 'paragraph', paragraph: { rich_text: [{ text: { content: '人工备注' } }] } }];
  let created = 0;
  mockNotionReq.mockImplementation(async (_token, path, method, body) => {
   if (path === '/databases/db-runs' && method === 'GET') return { properties: {} };
   if (path.startsWith('/blocks/') && method === 'GET') {
    const id = path.split('/')[2];
    return { results: id === 'agent-page' ? blocks : blocks.find(b => b.id === id)?.toggle.children || [], has_more: false };
   }
   if (path === '/blocks/agent-page/children' && method === 'PATCH') {
    const block = { ...structuredClone(body.children[0]), id: `machine-${++created}` }; blocks.push(block); return { results: [block] };
   }
   if (path.startsWith('/blocks/') && method === 'DELETE') { blocks.splice(blocks.findIndex(b => b.id === path.split('/')[2]), 1); return {}; }
   return {};
  });
  await pushTaskRunsForTest(pool, 'fake-token');
  await pushTaskRunsForTest(pool, 'fake-token');
  expect(blocks).toHaveLength(2); expect(blocks[0].id).toBe('human'); expect(created).toBe(1);
  expect(blocks[1].toggle.children.map(c => c.paragraph.rich_text.map(t => t.text.content).join('')).join('')).toContain('回填'.repeat(3000)); expect(JSON.stringify(blocks)).not.toContain('secret-value');
 });
});

it('Agent Skill 来源链接优先使用该次运行冻结的页面', async () => {
 const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
 const block = buildTaskRunNotionBodyBlock({ ...RUN, context: { source: 'agents-api-skill', notion_source_page_id: '11111111111141118111111111111111', agent_api_skill: { notion_page_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }, task_payload: { notion_page_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } });
 const text = JSON.stringify(block);
 expect(text).toContain('aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa');
 expect(text).not.toContain('11111111111141118111111111111111');
});

it('冻结页面无效或非 Agent Skill 来源时沿用既有链接规则', async () => {
 const { buildTaskRunNotionBodyBlock } = await import('../notion-push-sync.js');
 const fallback='bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb';
 for (const context of [
  { source:'agents-api-skill', agent_api_skill:{ notion_page_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa-extra' } },
  { source:'other', agent_api_skill:{ notion_page_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } },
 ]) {
  const text=JSON.stringify(buildTaskRunNotionBodyBlock({ ...RUN, context, task_payload:{notion_page_id:fallback} }));
  expect(text).toContain(fallback);expect(text).not.toContain('aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa');
 }
});

it('Agent Skill 运行记录只在冻结任务、租户及原页一致时关联英文任务', async () => {
 const { pushTaskRunsForTest, NOTION_TASKS_DB } = await import('../notion-push-sync.js');
 const page='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tenant='tenant-fixture';
 const frozen={task_id:RUN.task_id,tenant_id:tenant,notion_page_id:page};
 const row={...RUN,task_page_id:null,task_tenant_id:tenant,
  context:{source:'agents-api-skill',agent_api_skill:frozen},
  task_payload:{execution_mode:'agents-api-skill',tenant_id:tenant,notion_page_id:page}};
 const pool=makePool({registered:true}); const original=pool.query; let current=row, targetDb=NOTION_TASKS_DB;
 pool.query=vi.fn(async(sql,params)=>{
  if (/brain_table = 'tasks'/.test(String(sql))) return {rows:targetDb ? [{notion_db_id:targetDb}] : []};
  if (/FROM task_runs r/.test(String(sql))) return {rows:[current]};
  return original(sql,params);
 });
 mockNotionReq.mockImplementation(async(_token,p,method)=>{
  if(p==='/databases/db-runs'&&method==='GET')return {properties:{}};
  if(p==='/pages'&&method==='POST')return {id:'agent-run-page'};
  return {};
 });
 await pushTaskRunsForTest(pool,'fake-token');
 let post=mockNotionReq.mock.calls.find(c=>c[1]==='/pages'&&c[2]==='POST');
 expect(post[3].properties.Task).toEqual({relation:[{id:page}]});
 for (const changed of [
  {context:{source:'agents-api-skill',agent_api_skill:{...frozen,task_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'}}},
  {task_tenant_id:'other-tenant'},
  {task_payload:{...row.task_payload,tenant_id:'other-tenant'}},
  {task_payload:{...row.task_payload,notion_page_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'}},
  {context:{source:'agents-api-skill',agent_api_skill:{...frozen,notion_page_id:'invalid'}}},
  {task_page_id:page,context:{source:'agents-api-skill',agent_api_skill:{...frozen,notion_page_id:'invalid'}}},
  {task_page_id:page,context:{source:'agents-api-skill'}},
  {task_page_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'},
  {context:{source:'other',agent_api_skill:frozen}},
 ]) {
  current={...row,...changed};mockNotionReq.mockClear();
  await pushTaskRunsForTest(pool,'fake-token');
  post=mockNotionReq.mock.calls.find(c=>c[1]==='/pages'&&c[2]==='POST');
  expect(post[3].properties.Task).toEqual({relation:[]});
 }
 current={...row,task_page_id:page};
 for(const db of [null,'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']) {
  targetDb=db;mockNotionReq.mockClear();await pushTaskRunsForTest(pool,'fake-token');
  post=mockNotionReq.mock.calls.find(c=>c[1]==='/pages'&&c[2]==='POST');
  if (db) expect(post[3].properties.Task).toEqual({relation:[]});
  else expect(post[3].properties.Task).toBeUndefined();
 }
 targetDb=NOTION_TASKS_DB;current={...row,task_page_id:page};mockNotionReq.mockClear();
 await pushTaskRunsForTest(pool,'fake-token');
 post=mockNotionReq.mock.calls.find(c=>c[1]==='/pages'&&c[2]==='POST');
 expect(post[3].properties.Task).toEqual({relation:[{id:page}]});
 current={...row,task_page_id:page,context:{source:'ssh-workflow'}};mockNotionReq.mockClear();
 await pushTaskRunsForTest(pool,'fake-token');
 post=mockNotionReq.mock.calls.find(c=>c[1]==='/pages'&&c[2]==='POST');
 expect(post[3].properties.Task).toEqual({relation:[{id:page}]});
});
