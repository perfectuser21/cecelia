import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  CODING_PATHWAY_COMPLETION_SQL, codingPathwayMutationError, readShippingEvidence,
} from '../../lib/coding-pathway-completion.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function frozenTask() {
  const id = randomUUID(), current_run_id = randomUUID();
  const actor = 'developer', repo = 'perfectuser21/cecelia', head_sha = 'a'.repeat(40);
  const identity = { task_id:id, actor, head_sha, pr_url:`https://github.com/${repo}/pull/23` };
  const report = name => ({
    path:`/fixtures/run-${name}`, command:`check ${name}`, sha256:hash(name), result:'PASS',
    verifier:'reviewer', base_sha:'b'.repeat(40), head_sha,
  });
  const meta = report('meta.log'), list = report('sha256.txt');
  const before = report('base-api.log'), after = report('candidate-api.log');
  const old = report('base-cli.log'), next = report('candidate-cli.log');
  list.sha256 = hash([before, after, old, next, meta].map(r => `${r.sha256}  ${r.path}\n`).join(''));
  const evidence = [meta, next, after, old, before, list];
  const bindings = { 来源:meta, 输出:next, 行为:after, 对照:old, 独验:list };
  const proof = Object.entries(bindings).map(([criterion, r]) => ({ criterion, ref:r.path, sha256:r.sha256 }));
  const play = { actor, playbook:'bug-fix', source_revision:'c'.repeat(40) };
  const candidate = { ...identity, repo, pr_number:23, schema_version:1, current_run_id };
  return {
    id, task_type:'codex_dev', executor_kind:'external-worker', status:'in_progress', claimed_by:actor,
    payload:{ current_run_id, repo:'cecelia', base_repo:repo, work_kind:'coding_mutation', executor:'codex',
      orchestrator:'codex-bridge', director_request:true, base_sha:'d'.repeat(40) },
    result:{
      coding_pathway_selection:{ ...play, intent:'校验报告', acceptance:Object.keys(bindings) },
      coding_pathway_stage_verification:{ ...identity, ...play, stage:'candidate', verdict:'recorded',
        evidence:proof.slice(1), pending_criteria:['来源'] },
      coding_pathway_verification:{ ...identity, ...play, verdict:'pass', evidence:proof },
      ship_candidate:{ ...candidate, stage:'candidate', merged:false, pr_state:'OPEN', evidence,
        dod_evidence:Object.fromEntries(proof.map(e => [e.criterion, e.sha256])) },
      ship_terminal:{ ...candidate, pr_state:'MERGED', merge_sha:'e'.repeat(40), pending_criteria:[] },
    },
  };
}

export function frozenManifestCases(getDb) {
  async function expectEvidence(task, valid, name) {
    const db = getDb();
    await db.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS executor_kind text');
    const gate = await db.query(`SELECT ${CODING_PATHWAY_COMPLETION_SQL} AS allowed
      FROM jsonb_populate_record(NULL::tasks,$1) AS tasks`, [task]);
    expect([Boolean(readShippingEvidence(task)), gate.rows[0].allowed], name).toEqual([valid, valid]);
  }

  it('冻结清单只供复核，新增和追加候选仍须逐份绑定', () => {
    const task = frozenTask();
    const { ship_candidate, coding_pathway_selection } = task.result;
    const prior = structuredClone(ship_candidate);
    prior.evidence.splice(4, 1);
    for (const original of [undefined, prior]) {
      const result = { coding_pathway_selection, ship_candidate:original };
      expect(codingPathwayMutationError({ ...task, result }, { ship_candidate }, task.status)?.code)
        .toBe('SHIP_REPORT_UNLINKED');
    }
  });

  it.each(['换序', '追加', '插入', '无阶段凭证插入'])('全量直绑的报告允许%s', async action => {
    const task = frozenTask();
    const { ship_candidate:c, coding_pathway_verification:v, coding_pathway_selection:s } = task.result;
    const bind = (criterion, row) => {
      s.acceptance.push(criterion);
      c.dod_evidence[criterion] = row.sha256;
      v.evidence.push({ criterion, ref:row.path, sha256:row.sha256 });
    };
    const rows = c.evidence;
    bind('基线', rows[4]);
    if (action === '换序') [rows[1], rows[2]] = [rows[2], rows[1]];
    else {
      const extra = { ...rows[0], path:'/fixtures/run-candidate-perf.log', sha256:hash('追加') };
      if (action === '追加') rows.push(extra);
      else rows.splice(-1, 0, extra);
      if (action === '无阶段凭证插入') delete task.result.coding_pathway_stage_verification;
      bind('追加', extra);
    }
    const patch = { ship_candidate:c, coding_pathway_verification:v };
    expect(codingPathwayMutationError({ ...task, result:{ coding_pathway_selection:s } }, patch, task.status)).toBeNull();
    await expectEvidence(task, true);
  });

  it.each(['额外性能报告', '独立命名基线', '大写基线摘要', '大写清单摘要', '额外普通日志', '残缺直绑报告', '残缺追加报告'])('全量直绑及阶段验收核对%s', async kind => {
    const task = frozenTask();
    const { ship_candidate:c, coding_pathway_verification:v, coding_pathway_stage_verification:g,
      coding_pathway_selection:s } = task.result;
    const items = c.evidence;
    if (kind === '额外性能报告') {
      items.splice(-1, 0, { ...items[0], path:'/fixtures/run-candidate-perf.log', sha256:hash('性能') });
    } else if (kind === '独立命名基线') {
      for (const row of items) row.path = row.path.replace('run-base-', 'run-reference-');
    }
    const order = [items[4], items[2], items[3], items[1], ...items.slice(5, -1), items[0]];
    items.at(-1).sha256 = hash(order.map(r => `${r.sha256}  ${r.path}\n`).join(''));
    s.acceptance = items.map(item => item.path);
    c.dod_evidence = Object.fromEntries(items.map(item => [item.path, item.sha256]));
    v.evidence = items.map(item => ({ criterion:item.path, ref:item.path, sha256:item.sha256 }));
    g.evidence = v.evidence.slice(1);
    g.pending_criteria = s.acceptance.slice(0, 1);
    if (kind.startsWith('大写')) {
      const row = kind === '大写基线摘要' ? items[4] : items.at(-1);
      row.sha256 = row.sha256.toUpperCase();
      c.dod_evidence[row.path] = row.sha256;
    }
    if (kind === '额外普通日志') {
      items.push({ path:'/fixtures/extra.log', sha256:hash('额外日志'), command:'cat extra.log', result:'PASS' });
    }
    if (kind === '残缺追加报告') {
      items.push({ path:'/fixtures/base-only.log', sha256:hash('残缺追加'), command:'cat base-only.log',
        result:'PASS', base_sha:items[0].base_sha });
    }
    if (kind === '残缺直绑报告') {
      delete items[4].head_sha;
      delete items[4].verifier;
    }
    const stage = { ship_candidate:c, coding_pathway_stage_verification:g };
    const start = { coding_pathway_selection:s };
    expect(codingPathwayMutationError({ ...task, result:start }, stage, task.status)).toBeNull();
    expect(codingPathwayMutationError({ ...task, result:{ ...start, ...stage } },
      { coding_pathway_verification:v }, task.status)).toBeNull();
    await expectEvidence(task, !kind.startsWith('残缺'));
  });

  it('同一已冻结候选不得删除未单独绑定的报告', () => {
    const task = frozenTask();
    const candidate = structuredClone(task.result.ship_candidate);
    candidate.evidence.splice(4, 1);
    const patch = { ship_candidate:candidate };
    expect(codingPathwayMutationError(task, patch, task.status)?.code).toBe('SHIP_EVIDENCE_IMMUTABLE');
    expect(codingPathwayMutationError(task, { ...patch,
      coding_pathway_verification:task.result.coding_pathway_verification }, task.status)?.code).toBe('SHIP_EVIDENCE_IMMUTABLE');
  });

  it('冻结清单覆盖双版本报告且 JS 和 PostgreSQL 一致拒绝异常证据', async () => {
    for (const [name, mutate] of [
      ['完整清单', null],
      ['未映射报告改变摘要大小写', rows => { rows[4].sha256 = rows[4].sha256.toUpperCase(); }],
      ['替换未映射内容', rows => { rows[4].sha256 = hash('替换'); }],
      ['伪清单', (rows, c, v) => { rows[5].sha256 = c.dod_evidence.独验 = v.evidence[4].sha256 = hash('伪'); }],
      ['缺元数据', rows => rows.shift()],
      ['缺配对', rows => rows.splice(2, 1)],
      ['清单遗漏未映射报告', (rows, c, v) => {
        const without = [rows[2], rows[3], rows[1], rows[0]].map(r => `${r.sha256}  ${r.path}\n`).join('');
        rows[5].sha256 = c.dod_evidence.独验 = v.evidence[4].sha256 = hash(without);
      }],
      ['未映射报告缺基线', rows => { delete rows[4].base_sha; }],
      ['未映射报告仅留基线', rows => { delete rows[4].head_sha; delete rows[4].verifier; }],
      ['重复报告', rows => rows.push(rows[4])],
      ['借用直绑摘要', rows => { rows[4].sha256 = rows[3].sha256; }],
      ['异源', rows => { rows[4].path = '/other/run-base-api.log'; }],
      ['换序', rows => { [rows[1], rows[2], rows[3], rows[4]] = [rows[2], rows[1], rows[4], rows[3]]; }],
      ['自审', rows => rows.forEach(row => { row.verifier = 'developer'; })],
      ['失败报告', rows => { rows[4].result = 'FAIL'; }],
      ['错签', rows => { rows[4].verifier = 'other'; }],
      ['错基线', rows => { rows[4].base_sha = 'f'.repeat(40); }],
      ['错候选', rows => { rows[4].head_sha = 'f'.repeat(40); }],
      ['错运行', (_, c) => { c.current_run_id = randomUUID(); }],
      ['错凭证', (_, c, v) => { v.head_sha = 'f'.repeat(40); }],
      ['凭证错引', (_, c, v) => { v.evidence[2].ref = v.evidence[1].ref; }],
      ['缺原验收凭证', (_, c, v, t) => { delete t.result.coding_pathway_verification; }],
      ['未绑定清单', (_, c) => { delete c.dod_evidence.独验; }],
      ['未绑定验收项', (_, c) => { delete c.dod_evidence.行为; }],
      ['非受管', (_, c, v, t) => { t.executor_kind = 'headed-session'; }],
    ]) {
      const task = frozenTask();
      const { ship_candidate:c, coding_pathway_verification:v } = task.result;
      mutate?.(c.evidence, c, v, task);
      await expectEvidence(task, !mutate, name);
    }
  });
}
