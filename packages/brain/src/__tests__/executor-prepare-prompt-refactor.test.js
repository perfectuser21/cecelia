/** 通过现役triggerCeceliaRun→Codex review→preparePrompt观察实际写出的prompt，预检处阻断spawn。 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { routeWork } from '../work-router.js';
import { readMethod } from '../lib/coding-investigation-materials.js';
vi.mock('../lib/coding-investigation-materials.js', () => ({ readMethod: vi.fn() }));
vi.mock('../execution-directory/legacy-relay.js', () => ({ withLegacyRelayExecution: async (_, run) => run() }));
const io = vi.hoisted(() => ({ query: vi.fn(), writeFile: vi.fn(), access: vi.fn(),
  spawn: vi.fn(() => { throw new Error('禁止真实spawn'); }), execSync: vi.fn(),
  card: null, diff: '',
}));
vi.mock('../db.js', () => ({ default: { query: io.query } }));
// 只放行单测中的入口保护；所有外部边界另行拒绝，绝不启动真实执行者。
vi.mock('../runtime-safety.js', async (original) => ({ ...await original(), assertExternalExecutionAllowed: vi.fn() }));
vi.mock('child_process', () => ({ spawn: io.spawn, execSync: io.execSync,
  exec: vi.fn(() => { throw new Error('禁止真实exec'); }),
  execFile: vi.fn(() => { throw new Error('禁止真实execFile'); }),
}));
vi.mock('fs/promises', () => ({ writeFile: io.writeFile, mkdir: vi.fn(), access: io.access }));
vi.mock('fs', async (original) => {
  const actual = await original(); const { resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url'); const root = resolve(process.cwd(), '../..');
  return { ...actual, readdirSync: vi.fn(() => []), unlinkSync: vi.fn(), existsSync: vi.fn(() => false),
    readFileSync: vi.fn((file, ...args) => {
      const target = file instanceof URL ? fileURLToPath(file) : resolve(String(file));
      if (target.includes('/.task-')) {
        if (io.card === null) throw new Error('owned fixture: no task card');
        return io.card;
      }
      if (!target.startsWith(`${root}/`) || target.includes('/.env') || /credential|auth\.json/.test(target)) throw new Error('禁止仓外文件/凭据读取');
      return actual.readFileSync(file, ...args);
    }),
  };
});
vi.mock('../learning-retriever.js', () => ({ buildLearningContext: vi.fn(async () => '') }));
let executor, resetBindings;
beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('禁止真实网络'); }));
  executor = await import('../executor.js');
  ({ _resetSkillBindingCacheForTest: resetBindings } = await import('../lib/skill-binding-registry.js'));
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.clearAllMocks(); resetBindings(); io.card = null; io.diff = '';
  io.query.mockResolvedValue({ rows: [] }); io.writeFile.mockResolvedValue(undefined);
  io.execSync.mockImplementation((command) => {
    if (command === 'git diff origin/main..HEAD') return io.diff;
    throw new Error('禁止非fixture shell');
  });
  io.access.mockRejectedValue(Object.assign(new Error('owned binary unavailable'), { code: 'ENOENT' }));
});
async function reviewPrompt(task) {
  const result = await executor.triggerCeceliaRun(task);
  expect(result).toMatchObject({ success: false, configError: true, reason: 'codex_binary_missing', taskId: task.id });
  const prompts = io.writeFile.mock.calls.filter(([file]) => String(file).endsWith('.txt'));
  expect(prompts, '真实review消费者必须且只能写出一次prompt').toHaveLength(1);
  expect(String(prompts[0][0])).toContain(task.id);
  expect(io.access).toHaveBeenCalledOnce();
  expect(io.spawn).not.toHaveBeenCalled(); expect(global.fetch).not.toHaveBeenCalled();
  return prompts[0][1];
}
function task(type, payload = {}) {
  return { id: `owned-prompt-${type}`, task_type: type, title: 'owned title', description: 'owned description', payload };
}
describe('现役review消费者的真实prompt路由', () => {
  it('spec_review读取实际Task Card输入并写出/spec-review内容', async () => {
    io.card = 'owned task card';
    expect(await reviewPrompt(task('spec_review', { branch: 'cp-owned-review' }))).toBe('/spec-review\n\nowned task card');
  });
  it('Task Card不存在时spec_review使用description，不退到默认/dev', async () => {
    expect(await reviewPrompt(task('spec_review', { branch: 'cp-owned-missing' }))).toBe('/spec-review\n\nowned description');
  });
  it('code_review_gate消费真实git差异边界输入', async () => {
    io.diff = '+owned change';
    expect(await reviewPrompt(task('code_review_gate', { branch: 'cp-owned-diff' }))).toBe('/code-review-gate\n\nowned description\n\n## Git Diff\n```diff\n+owned change\n```');
    expect(io.execSync).toHaveBeenCalledWith('git diff origin/main..HEAD', expect.objectContaining({ encoding: 'utf-8', timeout: 15000 }));
  });
  it('code_review_gate没有branch不读取工作树diff', async () => {
    expect(await reviewPrompt(task('code_review_gate'))).toBe('/code-review-gate\n\nowned description');
    expect(io.execSync).not.toHaveBeenCalled();
  });
  it.each([
    ['prd_review', {}, '/prd-review\n\nowned description'],
    ['initiative_review', { phase: 3, initiative_id: 'owned-initiative' }, '/initiative-review --phase 3 --initiative-id owned-initiative\n\nowned description'],
    ['initiative_verify', { initiative_id: 'owned-initiative' }, '/architect verify --initiative-id owned-initiative\n\nowned description'],
    ['architecture_design', {}, '/architect\n\nowned description'],
    ['decomp_review', {}, '/decomp-check\n\nowned description'],
  ])('%s由真实任务路由消费对应handler', async (type, payload, expected) => {
    expect(await reviewPrompt(task(type, payload))).toBe(expected);
  });
});

describe('独立编码评审从路由到 Codex 启动边界', () => {
  const title = '只评审订单模块';
  const description = '检查重复支付\n  引用文件和行号，不能修改代码。';
  const route = routeWork({source:'api', source_id:'review', declared_domain:'coding', mutation_intent:'read_only', title, description});
  const review = {id:'owned-code-review', title, description, task_type:route.canonical_task_type,
    payload:{work_kind:route.work_kind, repo_path:'/owned/repo', since_hours:6, skill_override:'/dev'}};

  it.each(['true', 'continue'])('退役拆解标记 %s 不能借只读评审启动', async decomposition => {
    const result = await executor.triggerCeceliaRun({...review, payload:{...review.payload, decomposition}});
    expect(result).toMatchObject({success:false, reason:'retired_decomposition'});
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it('只读评审保留原话与固定原稿，由 Poteto Mode 选择方法', async () => {
    expect(route).toMatchObject({work_kind:'coding_review', canonical_task_type:'code_review'});
    readMethod.mockResolvedValueOnce(['固定模式原文', '固定调查原文']);
    io.access.mockResolvedValueOnce(undefined);
    await executor.triggerCeceliaRun(review);
    expect(io.spawn).toHaveBeenCalledOnce();
    const args = io.spawn.mock.calls[0][1];
    const prompt = args.at(-1);
    for (const part of [title, description, '/owned/repo', '6h', '固定模式原文', '固定调查原文', 'Poteto Mode', 'verdict'])
      expect(prompt).toContain(part);
    expect(prompt).not.toMatch(/和 investigation 原稿执行|^\/decomp/i);
    expect(readMethod).toHaveBeenCalledWith('2f87c854fe3e2fcda44ca86b46ede35aad3c46b7');
    expect(args.slice(args.indexOf('--sandbox'), args.indexOf('--sandbox') + 2)).toEqual(['--sandbox','read-only']);
    expect(prompt).not.toMatch(/^\s*\/(?:dev|code-review)/);
  });

  it('固定来源校验失败时不启动裸命令', async () => {
    readMethod.mockReset().mockRejectedValueOnce(new Error('coding_investigation_blob_mismatch'));
    io.access.mockResolvedValueOnce(undefined);
    expect(await executor.triggerCeceliaRun(review)).toMatchObject({success:false, error:'coding_investigation_blob_mismatch'});
    expect(io.writeFile).not.toHaveBeenCalled();
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it.each(['review','qa','audit','pr_review'])('显式 %s 编码评审也只读执行固定调查', async type => {
    const routed = routeWork({source:'api', source_id:type, declared_domain:'coding', mutation_intent:'read_only',
      requested_task_type:type, title, description});
    expect(routed.work_kind).toBe('coding_review');
    readMethod.mockReset().mockResolvedValueOnce(['固定模式原文', '固定调查原文']);
    io.access.mockResolvedValueOnce(undefined);
    const result = await executor.triggerCeceliaRun({...review, task_type:routed.canonical_task_type,
      payload:{...review.payload, work_kind:routed.work_kind, requested_task_type:type, pr_number:321}});
    expect(io.spawn, JSON.stringify(result)).toHaveBeenCalledOnce();
    const args = io.spawn.mock.calls[0][1];
    expect(args).toContain('read-only');
    for (const part of [title, description, '固定模式原文', '固定调查原文', '321']) expect(args.at(-1)).toContain(part);
  });

  it('非编码 pr_review 保留原技能路由', async () => {
    const prompt = await executor.preparePrompt(task('pr_review', {work_kind:'operations', skill_override:'/ops-review'}));
    expect(prompt).toMatch(/^\/ops-review\b/);
    expect(readMethod).not.toHaveBeenCalled();
  });

  it.each(['review','qa','audit'])('%s 保留非编程行为', async type => {
    expect(await executor.preparePrompt(task(type, {...review.payload, work_kind:'operations'}))).toBe('/code-review /owned/repo --since=6h');
    expect(readMethod).not.toHaveBeenCalled();
  });
});

describe('独立编码评审的进程输出与回调', () => {
  const valid = {verdict:'PASS', summary:'订单检查完整'};
  const rejected = {verdict:'FAIL', summary:'重复支付', findings:[{path:'orders.js',line:9}]};
  async function launch(type = 'code_review', kind = 'coding_review') {
    const child = Object.assign(new EventEmitter(), {stdout:new EventEmitter(), stderr:new EventEmitter(), unref:vi.fn()});
    io.spawn.mockReturnValueOnce(child);
    io.access.mockResolvedValueOnce(undefined);
    readMethod.mockReset().mockResolvedValue(['代码评审模式', '只读调查']);
    global.fetch.mockResolvedValueOnce({ok:true});
    const launch = await executor.triggerCeceliaRun(task(type, {work_kind:kind}));
    expect(launch).toMatchObject({success:true,executor:'codex-review'});
    return {child, launch};
  }

  function callback(launch) {
    expect(global.fetch).toHaveBeenCalledOnce();
    const [url, request] = global.fetch.mock.calls[0];
    expect(url).toMatch(/\/api\/brain\/execution-callback$/);
    const payload = JSON.parse(request.body);
    expect(payload).toMatchObject({task_id:launch.taskId,run_id:launch.runId,coding_type:'codex-review'});
    return payload;
  }

  it.each(['code_review','review','qa','audit','pr_review'])('%s 读完跨退出事件的 UTF-8 输出再回调', async type => {
    const {child, launch:run} = await launch(type);
    const bytes = Buffer.from(JSON.stringify(valid));
    const cut = bytes.indexOf('订单') + 1;
    child.stdout.emit('data',bytes.subarray(0,cut));
    child.emit('exit',0);
    expect(global.fetch).not.toHaveBeenCalled();
    child.stdout.emit('data',bytes.subarray(cut));
    child.emit('close',0);
    expect(callback(run)).toMatchObject({status:'AI Done',result:valid});
  });

  it.each([
    ['',0], ['没有结论',0], ['{"verdict":"PASS",}',0], ['{"verdict":"PASS"}',0],
    ['{"verdict":"PASS","summary":" "}',0], [JSON.stringify([valid]),0],
    [JSON.stringify(valid) + JSON.stringify(rejected),0], ['日志' + JSON.stringify(valid),0],
    [JSON.stringify(valid),1], [JSON.stringify(valid),null],
  ])('不把不合规输出或异常退出当成通过 %s exit=%s', async (text, code) => {
    const {child, launch:run} = await launch();
    child.stdout.emit('data', Buffer.from(text));
    child.emit('exit',code);
    child.emit('close',code);
    expect(callback(run)).toMatchObject({status:'AI Failed',result:{verdict:'FAIL',summary:expect.any(String)}});
  });

  it.each([0,1])('保留明确 FAIL 的全部信息，退出码 %s', async code => {
    const {child, launch:run} = await launch();
    child.stdout.emit('data',Buffer.from(JSON.stringify(rejected)));
    child.emit('exit',code);
    child.emit('close',code);
    expect(callback(run)).toMatchObject({status:'AI Failed',result:rejected});
  });

  it('启动失败随后收到退出和关闭也只回调一次', async () => {
    const {child, launch:run} = await launch();
    child.emit('error',new Error('spawn failed'));
    child.emit('exit',1);
    child.emit('close',1);
    expect(callback(run)).toMatchObject({status:'AI Failed',result:{verdict:'FAIL'}});
  });

  it('其他审查仍按原退出事件和文本摘要回调', async () => {
    const {child, launch:run} = await launch('spec_review','operations');
    child.stdout.emit('data',Buffer.from('原有文本'));
    child.emit('exit',0);
    expect(callback(run)).toMatchObject({status:'AI Done',result:{verdict:'PASS',summary:'原有文本'}});
    child.emit('close',0);
    expect(global.fetch).toHaveBeenCalledOnce();
  });
});
