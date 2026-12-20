/**
 * activity-contract-sync.test.js — 主干活动契约 git→Brain→Notion（决策 0834e2fb / 92f6226b，任务 2fdd5f12）
 *
 * 真身在 zenithjoy-workspace 仓 product-map/contracts/*.yaml；Brain journey_steps 只存只读副本（contract + 仓库哈希 + 正本链接）。
 * 钉：①哈希不变不拉 YAML ②变了才拉并按 (capability_key, activity_key) 写回 ③仓库删掉的活动标 deprecated
 * ④30min 自 gate ⑤同步连续失败超 2h 才告警且只告一次 ⑥Notion 属性只读标记 + 链回正本。
 */
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as yaml from 'js-yaml';
import { hash } from './fixtures/shared-activity-contracts.js';

vi.mock('../alerting.js', () => ({ raise: vi.fn(async () => {}) }));

import { raise } from '../alerting.js';
import {
  syncActivityContracts,
  runBackboneContractJob,
  CONTRACT_REPO,
  CHECK_INTERVAL_MS,
  DRIFT_ALERT_MS,
  readActivityBinding,
} from '../activity-contract-sync.js';

const HEAD = 'a'.repeat(40);
const YAML = `
version: 1
capability: keyword_acquisition
workflow: social-keyword-leadgen
name: 关键词获客
activities:
  - key: preflight
    name: 预检
    order: 1
    version: 1.0.0
    compatibility: backward
    owner: { department: line02 智能获客, agent: 获客采收员 }
    inputs: [{ type: Device, cardinality: one, fields: [serial] }]
    outputs: [{ type: Run, cardinality: one, effect: create, fields: [run_tag] }]
    preconditions: ["不在触达时窗"]
    postconditions: [{ probe: pf_lock_acquired, asserts: "本 run 持有设备锁" }]
    execution: { location: xian-m4, via: "crontab → harvest-cron.sh" }
    budget: { max_duration_s: 300, heartbeat_s: 60 }
    resources: { locks: ["device:<serial>"], limits: [] }
    idempotency: { dedupe_key: "Run.run_tag", on_duplicate: reject }
    failure:
      empty_ok: []
      retryable: ["lock_busy"]
      needs_human: { cases: ["device_offline"], alert: { channel: bark, object: "离线 → Bark" } }
      fatal: []
    side_effects: [{ kind: internal_write, target: 设备锁, description: "持锁期间独占手机" }]
    invokers: [code]
    steps:
      - { key: acquire_device_lock, name: 拿设备锁, order: 1, reads: [Device.serial], writes: [Device.lock_holder], check: "lock-acquire rc=0", implementation: { status: implemented, ref: "douyin-phone-adb:2131" }, uses_llm: false, on_fail: "retry:3", dod: { mode: checkpoint, readback: { type: metric, ref: metrics.lock_acquired, expect: { op: "==", value: 1 } } } }
      - { key: read_account_mark, name: 读账号标记, order: 2, reads: [Device.serial], writes: [], check: "我页抖音号 == sender_id", implementation: { status: missing, ref: "6b133a81" }, uses_llm: false, dod: { mode: hard, readback: { type: evidence, glob: "{tag}-acct.xml", match: "抖音号", expect: { op: ">=", value: 1 } } } }
  - key: discovery
    name: 发现
    order: 2
    version: 1.0.0
    compatibility: breaking
    owner: { department: line02 智能获客 }
    inputs: [{ type: Keyword, cardinality: many, fields: [word] }]
    outputs: [{ type: Video, cardinality: many, effect: create, fields: [video_id] }]
    preconditions: ["设备锁由本 run 持有"]
    postconditions: [{ probe: disc_candidates_persisted, asserts: "候选落库" }]
    execution: { location: phone, via: "harvest-keyword.sh" }
    budget: { max_duration_s: 600, heartbeat_s: 60 }
    resources: { locks: [], limits: [{ name: max_videos_per_word, value: 4 }] }
    idempotency: { dedupe_key: "Video.video_id", on_duplicate: skip }
    failure:
      empty_ok: ["no_cards"]
      retryable: []
      needs_human: { cases: [], alert: { channel: bark, object: "改版 → Bark" } }
      fatal: ["hash_mismatch"]
    side_effects: []
    invokers: [code, agent]
    model: [{ provider: openrouter, model: bytedance/ui-tars-1.5-7b, purpose: 视觉定位兜底 }]
    steps:
      - { key: open_search, name: 打开搜索, order: 1, reads: [Keyword.word], writes: [], check: "搜索框回读", implementation: { status: implemented, ref: "x" }, uses_llm: true, dod: { mode: checkpoint, readback: { type: metric, ref: metrics.search_opened } } }
    known_gaps: [{ gap: "现状在 delivery 才落库", task: 8bb3af55 }]
`;
const contract = yaml.load(YAML);
const activityHash = key => hash({...contract.activities.find(a=>a.key===key),from:'keyword_acquisition'});
const digestOf = () => {
  const activities=contract.activities.map(a=>({...a,from:'keyword_acquisition'}));
  return JSON.stringify({capabilities:{keyword_acquisition:{sha256:hash({...contract,activities}),activities:Object.fromEntries(activities.map(a=>[a.key,hash(a)]))}}});
};

/** 假 fetch：按 URL 回 head / contracts.json / YAML，记录调用 */
function fakeGithub({ digest, yaml = YAML, fail = false }) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (fail) return { ok: false, status: 502, text: async () => 'bad gateway' };
    if (url.includes('/commits/main')) return { ok: true, status: 200, text: async () => HEAD };
    if (url.includes('generated/contracts.json')) return { ok: true, status: 200, text: async () => digest };
    if (url.includes('contracts/keyword_acquisition.yaml')) return { ok: true, status: 200, text: async () => yaml };
    return { ok: false, status: 404, text: async () => '' };
  };
  return { fetchFn, calls };
}

/** 假 pool：journey_steps 行 + working_memory，按 SQL 文本路由 */
/** syncSteps 的 INSERT/UPDATE 参数顺序固定：key 或 (activity_id, step_order, key, activity_key, mode, readback, ...)；按列名取，不靠位置猜。 */
function stepRow(text, params) {
  const cols = {};
  const insert = text.match(/INSERT INTO steps\s*\(([^)]*)\)/);
  if (insert) insert[1].split(',').map((c) => c.trim()).forEach((c, i) => { cols[c] = params[i]; });
  else for (const m of text.matchAll(/(\w+)\s*=\s*(?:COALESCE\()?\$(\d+)/g)) cols[m[1]] = params[Number(m[2]) - 1];
  if (!insert) cols.key = params[0];
  for (const k of ['readback', 'inputs', 'outputs']) if (typeof cols[k] === 'string') cols[k] = JSON.parse(cols[k]);
  return cols;
}
function fakePool(stepRows = [], memory = {}) {
  const queries = [];
  const rows = stepRows.map((r) => ({ ...r }));
  return {
    rows, memory, queries, steps: [], cells: [],
    async connect() { return {query:this.query.bind(this),release(){}}; },
    async query(text, params = []) {
      queries.push({ text, params });
      if (/INSERT INTO (activity|workflow)_definition_versions/.test(text)) return {rows:[{id:'version'}]};
      if (/FROM information_schema\.columns/.test(text) && /'steps'/.test(text)) return { rows: [{ n: 5 }] };
      if (/FROM activities\s+WHERE capability_key = \$1/.test(text)) return { rows: rows.filter((r) => r.capability_key === params[0] && r.activity_key).map((r) => ({ activity_key: r.activity_key, id: r.id })) };
      if (/SELECT id,key FROM steps WHERE activity_id/.test(text)) return { rows: this.steps.filter((x) => x.activity_id === params[0]).map((x) => ({ id: x.key, key: x.key })) };
      if (/SELECT activity_id, step_order, source_sha256 FROM steps WHERE key/.test(text)) {
        const found = this.steps.filter((x) => x.key === params[0]);
        return { rows: found, rowCount: found.length };
      }
      if (/^\s*INSERT INTO activity_cells/.test(text)) { this.cells.push({ journey_id: params[0], step_id: params[1], cell_key: params[2] }); return { rows: [], rowCount: 1 }; }
      if (/^\s*INSERT INTO steps/.test(text)) { this.steps.push(stepRow(text, params)); return { rows: [], rowCount: 1 }; }
      if (/^\s*UPDATE steps/.test(text)) { Object.assign(this.steps.find((x) => x.key === params[0]), stepRow(text, params)); return { rows: [], rowCount: 1 }; }
      if (/FROM workflows/.test(text)) return {rows: rows.length ? [{id:'w',key:'workflow',capability_id:'J',source_repo:CONTRACT_REPO,source_path:'product-map/contracts/keyword_acquisition.yaml',source_capability:'keyword_acquisition',source_workflow:'social-keyword-leadgen'}] : []};
      if (/FROM working_memory/.test(text)) {
        const v = memory[params[0]];
        return { rows: v ? [{ value_json: v }] : [] };
      }
      if (/INSERT INTO working_memory/.test(text)) { memory[params[0]] = JSON.parse(params[1]); return { rows: [] }; }
      if (/FROM activities/.test(text) && /capability_key=ANY/.test(text)) return { rows: rows.filter(r=>params[0].includes(r.capability_key)).sort((a,b)=>a.id.localeCompare(b.id)).map((r) => ({ ...r })) };
      if (/^\s*UPDATE activities SET name/.test(text)) {
        const r = rows.find((x) => x.id === params[0]);
        Object.assign(r, { name: params[1], contract: JSON.parse(params[2]), contract_sha256: params[3], contract_source: params[4] });
        return { rows: [] };
      }
      if (/^\s*UPDATE activities SET status\s*=\s*'deprecated'/.test(text)) {
        rows.find((x) => x.id === params[0]).status = 'deprecated';
        return { rows: [{id:params[0]}] };
      }
      if (/^\s*INSERT INTO activities/.test(text)) {
        // 新 Activity 不再带 journey_id / step_number：位置由流程引用推出（迁移 527）
        rows.push({ id: `new-${params[2]}`, name: params[0], capability_key: params[1], activity_key: params[2], contract: JSON.parse(params[3]), contract_sha256: params[4], contract_source: params[5], status: 'planned' });
        return { rows: [{id:`new-${params[2]}`}] };
      }
      return { rows: [] };
    },
  };
}
const seeded = () => [
  { id: 's1', journey_id: 'J', capability_key: 'keyword_acquisition', activity_key: 'preflight', contract_sha256: null, status: 'planned' },
  { id: 's2', journey_id: 'J', capability_key: 'keyword_acquisition', activity_key: 'discovery', contract_sha256: null, status: 'planned' },
  { id: 's9', journey_id: 'J', capability_key: 'keyword_acquisition', activity_key: 'retired_step', contract_sha256: 'x', status: 'planned' },
];
const deps = (gh) => ({ fetchFn: gh.fetchFn, resolveToken: async () => 'tok' });

describe('syncActivityContracts', () => {
  it('正式同步默认读取器按业务锁取中央 Skill 并保存双来源',async()=>{
    const path='.claude/skills/demo/SKILL.md',central='perfectuser21/zenithjoy-skills',revision='b'.repeat(40),source='business-skills/zenithjoy/demo/SKILL.md';
    const skill='---\nname: demo\nversion: 1\n---\ncentral\n';
    const blob=bytes=>{const content=Buffer.from(bytes),sha=createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${content.length}\0`),content])).digest('hex');return {sha,size:content.length,encoding:'base64',content:content.toString('base64')};};
    const lock=JSON.stringify({version:1,repository:central,revision,profile:'zenithjoy',loader_sha256:'a'.repeat(64)});
    const catalog=JSON.stringify({version:1,profiles:{zenithjoy:{files:[{path,source,sha256:createHash('sha256').update(skill).digest('hex')}]}}});
    const files={[`${CONTRACT_REPO}/.skills-source.json`]:lock,[`${central}/distribution/catalog.json`]:catalog,[`${central}/${source}`]:skill};
    const trees=new Map(),blobs=new Map();
    for(const [key,value] of Object.entries(files)){const [owner,...parts]=key.split('/');const repoName=key.startsWith(CONTRACT_REPO)?CONTRACT_REPO:central;const file=key.slice(repoName.length+1);const record=blob(value);blobs.set(record.sha,record);const rows=trees.get(repoName)||[];rows.push({path:file,sha:record.sha,type:'blob',mode:'100644',size:record.size});trees.set(repoName,rows);}
    const fetchFn=async url=>{const m=url.match(/\/repos\/(perfectuser21\/(?:zenithjoy-workspace|zenithjoy-skills))\/git\/(commits|trees|blobs)\/([a-f0-9]{40})/);expect(m).toBeTruthy();const [,owner,kind,hash]=m;
      const value=kind==='commits'?{sha:hash,tree:{sha:'c'.repeat(40)}}:kind==='trees'?{sha:hash,truncated:false,tree:trees.get(owner)}:blobs.get(hash);
      return new Response(JSON.stringify(value),{status:200});};
    const binding={kind:'skill',repo:CONTRACT_REPO,revision:HEAD,path};
    expect(await readActivityBinding(binding,{fetchFn,token:'fixture'})).toBe(skill);
    expect(binding.resolved_source).toEqual({repo:central,path:source,revision});
  });
  it('哈希变了 → 拉 YAML，按 activity_key 写契约+仓库哈希+正本链接（钉在 commit）', async () => {
    const gh = fakeGithub({ digest: digestOf({ preflight: 'p1', discovery: 'd1' }) });
    const pool = fakePool(seeded());
    const out = await syncActivityContracts(pool, deps(gh));
    expect(out.head_sha).toBe(HEAD);
    const pf = pool.rows.find((r) => r.id === 's1');
    expect(pf.contract.key).toBe('preflight');
    expect(pf.contract_sha256).toBe(activityHash('preflight'));
    expect(pf.contract_source).toBe(`https://github.com/${CONTRACT_REPO}/blob/${HEAD}/product-map/contracts/keyword_acquisition.yaml`);
    expect(out.updated.sort()).toEqual(['keyword_acquisition.discovery', 'keyword_acquisition.preflight']);
  });

  it('仓库已删的活动 → 标 deprecated，不删行', async () => {
    const gh = fakeGithub({ digest: digestOf({ preflight: 'p1', discovery: 'd1' }) });
    const pool = fakePool(seeded());
    const out = await syncActivityContracts(pool, deps(gh));
    expect(pool.rows.find((r) => r.id === 's9').status).toBe('deprecated');
    expect(out.deprecated).toEqual(['keyword_acquisition.retired_step']);
  });

  it('哈希全一致 → 仍校验同commit契约，定义不重复更新', async () => {
    const gh = fakeGithub({ digest: digestOf({ preflight: 'p1', discovery: 'd1' }) });
    const rows = seeded().filter((r) => r.id !== 's9');
    rows[0].contract_sha256 = activityHash('preflight'); rows[1].contract_sha256 = activityHash('discovery');
    const pool = fakePool(rows);
    const out = await syncActivityContracts(pool, deps(gh));
    expect(gh.calls.some((u) => u.includes('.yaml'))).toBe(true);
    expect(pool.queries.some((q) => /UPDATE activities SET name/.test(q.text))).toBe(false);
    expect(out.updated).toEqual([]);
  });

  it('仓库新增活动 → 只按身份（能力键+活动键）插入，不写 journey_id / step_number；顺序走流程引用（backbone 3.0）', async () => {
    const gh = fakeGithub({ digest: digestOf({ preflight: 'p1', discovery: 'd1' }) });
    const pool = fakePool(seeded().filter((r) => r.activity_key === 'preflight'));
    const out = await syncActivityContracts(pool, deps(gh));
    const d = pool.rows.find((r) => r.activity_key === 'discovery');
    expect(d).toMatchObject({ name: '发现', capability_key: 'keyword_acquisition', contract_sha256: activityHash('discovery') });
    expect(d).not.toHaveProperty('journey_id');
    expect(d).not.toHaveProperty('step_number');
    const insert = pool.queries.find((q) => /^\s*INSERT INTO activities/.test(q.text));
    expect(insert.text).not.toMatch(/journey_id|step_number/);
    const ref = pool.queries.find((q) => /INSERT INTO workflow_activity_refs/.test(q.text) && q.params[1] === 'discovery');
    expect(ref.params[3]).toBe(2); // 顺序 = 合同里的 order，落在流程引用的 sequence_no
    expect(out.inserted).toEqual(['keyword_acquisition.discovery']);
  });

  it('GitHub 失败 → 抛错（由 job 记滞后），不写库', async () => {
    const gh = fakeGithub({ digest: '{}', fail: true });
    const pool = fakePool(seeded());
    await expect(syncActivityContracts(pool, deps(gh))).rejects.toThrow(/502/);
    expect(pool.queries.some((q) => /UPDATE activities|INSERT INTO activities/.test(q.text))).toBe(false);
  });
});

describe('runBackboneContractJob', () => {
  const noPush = async () => null;

  it('生产同步按合同落 Step：读回取 dod.readback、模式取 dod.mode，名字/动作/进出/失败处理照合同，没声明的不编造', async () => {
    const gh = fakeGithub({ digest: digestOf({}) });
    const pool = fakePool(seeded());
    const now = Date.parse('2026-10-05T05:00:00Z');
    const r = await runBackboneContractJob(pool, { ...deps(gh), now, force: true, push: noPush });
    expect(r.sync.ok).toBe(true);
    const lock = pool.steps.find((x) => x.key === 'keyword_acquisition.preflight.acquire_device_lock');
    expect(lock).toMatchObject({
      mode: 'checkpoint', readback: { type: 'metric', ref: 'metrics.lock_acquired', expect: { op: '==', value: 1 } },
      name: '拿设备锁', action: 'douyin-phone-adb:2131', inputs: ['Device.serial'], outputs: ['Device.lock_holder'], on_fail: 'retry:3',
    });
    const mark = pool.steps.find((x) => x.key === 'keyword_acquisition.preflight.read_account_mark');
    expect(mark).toMatchObject({ mode: 'hard', readback: { type: 'evidence' } });
    expect(mark.on_fail ?? null).toBeNull();
  });

  it('合同里有 Step 没写读回：整轮同步拒绝（不写库），按滞后处理', async () => {
    const bad = YAML.replace(', dod: { mode: checkpoint, readback: { type: metric, ref: metrics.search_opened } }', '');
    const digestBad = () => {
      const c = yaml.load(bad); const acts = c.activities.map((a) => ({ ...a, from: 'keyword_acquisition' }));
      return JSON.stringify({ capabilities: { keyword_acquisition: { sha256: hash({ ...c, activities: acts }), activities: Object.fromEntries(acts.map((a) => [a.key, hash(a)])) } } });
    };
    const gh = fakeGithub({ digest: digestBad(), yaml: bad });
    const pool = fakePool(seeded());
    const r = await runBackboneContractJob(pool, { ...deps(gh), now: Date.parse('2026-10-05T05:00:00Z'), force: true, push: noPush });
    expect(r.sync.ok).toBe(false);
    expect(r.sync.error).toMatch(/step_readback_missing.*keyword_acquisition\.discovery\.open_search/);
    expect(pool.steps).toEqual([]);
  });

  it('30min 自 gate：上次检查未满间隔 → 不打 GitHub', async () => {
    const gh = fakeGithub({ digest: digestOf({}) });
    const now = Date.parse('2026-09-28T05:00:00Z');
    const pool = fakePool([], { activity_contract_sync: { checked_at: new Date(now - CHECK_INTERVAL_MS + 60_000).toISOString(), ok: true } });
    const r = await runBackboneContractJob(pool, { ...deps(gh), now, push: noPush });
    expect(r.sync).toMatchObject({ skipped: true });
    expect(gh.calls).toEqual([]);
  });

  it('同步连续失败未满 2h 不告警；满 2h 告 P1 一次，再失败不重复告', async () => {
    raise.mockClear();
    const gh = fakeGithub({ digest: '{}', fail: true });
    const t0 = Date.parse('2026-09-28T00:00:00Z');
    const pool = fakePool([]);
    await runBackboneContractJob(pool, { ...deps(gh), now: t0, force: true, push: noPush });
    expect(raise).not.toHaveBeenCalled();
    expect(pool.memory.activity_contract_sync).toMatchObject({ ok: false, lag_since: new Date(t0).toISOString() });
    await runBackboneContractJob(pool, { ...deps(gh), now: t0 + DRIFT_ALERT_MS + 1, force: true, push: noPush });
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0][0]).toBe('P1');
    await runBackboneContractJob(pool, { ...deps(gh), now: t0 + DRIFT_ALERT_MS + 120_000, force: true, push: noPush });
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it('恢复后清滞后状态', async () => {
    const gh = fakeGithub({ digest: digestOf({}) });
    const pool = fakePool([], { activity_contract_sync: { ok: false, lag_since: '2026-09-28T00:00:00.000Z', alerted: true } });
    await runBackboneContractJob(pool, { ...deps(gh), now: Date.parse('2026-09-28T05:00:00Z'), force: true, push: noPush });
    expect(pool.memory.activity_contract_sync).toMatchObject({ ok: true, lag_since: null, alerted: false, head_sha: HEAD });
  });

  it('本 job 不写 Notion：列与页面正文都归六层目录投影（只剩一处写正文）', async () => {
    const gh = fakeGithub({ digest: digestOf({}) });
    const pool = fakePool([]);
    const r = await runBackboneContractJob(pool, { ...deps(gh), now: Date.now(), force: true });
    expect(r.sync.ok).toBe(true);
    expect(Object.keys(r)).toEqual(['sync']);
    const mod = await import('../activity-contract-sync.js');
    for (const gone of ['pushBackboneActivities', 'BACKBONE_DB_PROPS', 'buildBackboneActivityProps', 'syncBackboneBodies', 'buildBackboneActivityBody']) expect(mod).not.toHaveProperty(gone);
  });
});

describe('一轮固定Skill解析预算与缓存',()=>{
  function context(){
    const repo=CONTRACT_REPO,central='perfectuser21/zenithjoy-skills',revision='a'.repeat(40),cr='b'.repeat(40),tree1='c'.repeat(40),tree2='d'.repeat(40);
    const paths=['.claude/skills/one/SKILL.md','.claude/skills/two/SKILL.md'];
    const data=new Map([
      [repo,new Map([['.skills-source.json',JSON.stringify({version:1,repository:central,revision:cr,profile:'zenithjoy',loader_sha256:'e'.repeat(64)})]])],
      [central,new Map([['distribution/catalog.json',JSON.stringify({version:1,profiles:{zenithjoy:{files:paths.map((path,i)=>({path,source:`skills/${i}.md`,sha256:createHash('sha256').update(`body${i}`).digest('hex')}))}}})],['skills/0.md','body0'],['skills/1.md','body1']])],
    ]);
    const blobs=new Map(),calls=[];
    const fetchFn=async url=>{
      calls.push(url);const r=url.includes(`/repos/${central}/`)?central:repo,files=data.get(r),rev=r===repo?revision:cr,tree=r===repo?tree1:tree2;
      const rows=[...files].map(([path,text])=>{const bytes=Buffer.from(text),sha=createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`),bytes])).digest('hex');blobs.set(sha,{sha,size:bytes.length,encoding:'base64',content:bytes.toString('base64')});return {path,sha,type:'blob',mode:'100644',size:bytes.length};});
      return {ok:true,json:async()=>url.includes('/commits/')?{sha:rev,tree:{sha:tree}}:url.includes('/trees/')?{sha:tree,tree:rows}:blobs.get(url.split('/').at(-1))};
    };
    return {d:{fetchFn,token:'fixture',cache:new Map(),deadline:Date.now()+60000},calls,bindings:paths.map(path=>({kind:'skill',repo,revision,path}))};
  }
  it('同轮多个绑定复用固定锁/catalog内容，派生身份仍逐绑定核对',async()=>{
    const {d,calls,bindings}=context();
    expect(await readActivityBinding(bindings[0],d)).toBe('body0');
    expect(await readActivityBinding(bindings[1],d)).toBe('body1');
    expect(calls.filter(u=>u.includes('/commits/'))).toHaveLength(2); // one business commit and one central commit
    await expect(readActivityBinding({...bindings[0],resolved_source:{repo:'evil/repo',revision:bindings[0].revision,path:'evil'}},d)).rejects.toThrow();
    expect(calls.filter(u=>u.includes('/commits/'))).toHaveLength(2);
  });
  it('后续绑定不得重置总deadline，取消后即便命中缓存仍拒绝',async()=>{
    const {d,calls,bindings}=context();await readActivityBinding(bindings[0],d);const count=calls.length;
    d.deadline=Date.now()-1;await expect(readActivityBinding(bindings[1],d)).rejects.toMatchObject({code:'readiness_deadline_exceeded'});expect(calls).toHaveLength(count);
    d.deadline=Date.now()+60000;const controller=new AbortController();controller.abort();d.signal=controller.signal;
    await expect(readActivityBinding(bindings[0],d)).rejects.toMatchObject({code:'readiness_deadline_exceeded'});expect(calls).toHaveLength(count);
  });
});

describe('同步既有外仓tracked Skill不继承中央来源资格',()=>{
 const binding=()=>({kind:'skill',repo:'org/repo',path:'skills/check/SKILL.md',revision:'c'.repeat(40)});
 it.each(['---\nname: check\nversion: 1.0.0\n---\n# 原文\n','---\r\nname: check\r\nversion: 1.0.0\r\n---\r\n# 原文\r\n'])('外仓固定原文逐字保留且不探中央锁',async body=>{
  const calls=[],b=binding(),content=await readActivityBinding(b,{token:'fixture',fetchFn:async url=>{calls.push(url);return {ok:true,text:async()=>body};}});
  expect(content).toBe(body);expect(calls).toEqual([`https://api.github.com/repos/org/repo/contents/skills/check/SKILL.md?ref=${b.revision}`]);expect(b).not.toHaveProperty('resolved_source');
 });
 it('外仓缺原件拒绝，不回退到中央仓',async()=>{
  const calls=[];await expect(readActivityBinding(binding(),{token:'fixture',fetchFn:async url=>{calls.push(url);return {ok:false,status:404};}})).rejects.toThrow();expect(calls).toHaveLength(1);
 });
 it.each([b=>b.revision='main',b=>b.repo='../repo',b=>b.path='../SKILL.md',b=>b.path='skills/'+String.fromCharCode(0)+'/SKILL.md',b=>b.path='skills/'+String.fromCharCode(31)+'/SKILL.md',b=>b.resolved_source={repo:'perfectuser21/zenithjoy-skills',revision:'d'.repeat(40),path:'secret/SKILL.md'}])('外仓非法声明或伪造中央来源在网络前拒绝',async mutate=>{
  const b=binding();mutate(b);let calls=0;await expect(readActivityBinding(b,{token:'fixture',fetchFn:async()=>{calls++;return {ok:true,text:async()=>'body'};}})).rejects.toThrow();expect(calls).toBe(0);
 });
});

it('中央仓直接声明不得借普通外仓tracked兼容分支绕过业务锁',async()=>{
 let reads=0;await expect(readActivityBinding({kind:'skill',repo:'perfectuser21/zenithjoy-skills',path:'qualification/SKILL.md',revision:'c'.repeat(40)},
  {token:'fixture',fetchFn:async()=>{reads++;return {ok:true,text:async()=>'---\nname: central\nversion: 1\n---\nbody'};}})).rejects.toThrow();expect(reads).toBe(0);
});

import {validateImplementationBindings} from '../lib/implementation-bindings.js';
describe('同一同步请求的Code读取复用',()=>{
 const source={repo:CONTRACT_REPO,revision:'a'.repeat(40)},body='fixed code\n';
 function fixture(){const calls=[];return {calls,d:{token:'fixture',deadline:Date.now()+60000,cache:new Map(),fetchFn:async url=>{calls.push(url);return {ok:true,text:async()=>body};}}};}
 it('38活动304绑定只GET46文件，完整摘要逐个等价且新请求不共享',async()=>{
  const {d,calls}=fixture(),verified=[];
  for(let i=0;i<38;i++){
   const contract={implementation_bindings:Array.from({length:8},(_,j)=>({kind:'code',...source,path:`src/file${(i*8+j)%46}.js`}))};
   const actual=await validateImplementationBindings(contract,b=>readActivityBinding(b,d),{});expect(actual).toEqual(await validateImplementationBindings(contract,async()=>body,{}));verified.push(...actual);
  }
  expect(verified).toHaveLength(304);expect(calls).toHaveLength(46);await readActivityBinding({kind:'code',...source,path:'src/file0.js'},{...d});expect(calls).toHaveLength(47);
  await expect(validateImplementationBindings({implementation_bindings:[{kind:'code',...source,path:'src/file0.js',digest:'sha256:'+'0'.repeat(64)}]},b=>readActivityBinding(b,d),{})).rejects.toThrow(/digest/);expect(calls).toHaveLength(47);
 });
 it('repo/revision/path隔离、失败不缓存且命中检查deadline/取消',async()=>{
  const {d,calls}=fixture(),binding={kind:'code',...source,path:'same/SKILL.md'};
  for(const b of [binding,{...binding,repo:'org/repo'},{...binding,revision:'b'.repeat(40)},{...binding,path:'other.js'}])await readActivityBinding(b,d);expect(calls).toHaveLength(4);
  d.fetchFn=async url=>{calls.push(url);return {ok:false,status:403};};const missing={...binding,path:'missing.js'};await expect(readActivityBinding(missing,d)).rejects.toThrow();d.fetchFn=async url=>{calls.push(url);return {ok:true,text:async()=>body};};await readActivityBinding(missing,d);expect(calls).toHaveLength(6);
  d.deadline=Date.now()-1;await expect(readActivityBinding(binding,d)).rejects.toMatchObject({code:'readiness_deadline_exceeded'});d.deadline=Date.now()+60000;const control=new AbortController();control.abort();d.signal=control.signal;await expect(readActivityBinding(binding,d)).rejects.toMatchObject({code:'readiness_deadline_exceeded'});expect(calls).toHaveLength(6);
 });
});

it('Code驻留8MiB或200项满后只不memo，仍返回固定原文',async()=>{
 for(const [count,body] of [[201,'code'],[9,'x'.repeat(1024*1024)]]){
  let reads=0;const d={token:'fixture',fetchFn:async()=>{reads++;return {ok:true,text:async()=>body};}};
  const binding=i=>({kind:'code',repo:CONTRACT_REPO,revision:'a'.repeat(40),path:`src/${i}.js`});
  for(let i=0;i<count;i++)expect(await readActivityBinding(binding(i),d)).toBe(body);
  expect(await readActivityBinding(binding(count-1),d)).toBe(body);expect(reads).toBe(count+1);
  await readActivityBinding(binding(0),d);expect(reads).toBe(count+1);
 }
});
it('Code的await后预算超限不缓存，Skill不能命中同名Code',async()=>{
 let reads=0;const d={deadline:Date.now()+60000,token:'fixture',fetchFn:async()=>{reads++;return {ok:true,text:async()=>{d.deadline=Date.now()-1;return 'code';}};}},b={kind:'code',repo:'org/repo',revision:'a'.repeat(40),path:'same/SKILL.md'};
 await expect(readActivityBinding(b,d)).rejects.toMatchObject({code:'readiness_deadline_exceeded'});
 d.deadline=Date.now()+60000;d.fetchFn=async()=>{reads++;return {ok:true,text:async()=> 'code'};};await readActivityBinding(b,d);await readActivityBinding({...b,kind:'skill'},d);expect(reads).toBe(3);
});
