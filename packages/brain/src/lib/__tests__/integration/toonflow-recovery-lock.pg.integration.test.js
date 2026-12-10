import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DB_DEFAULTS } from '../../../db-config.js';
import { withUnreservedToonflowRecovery } from '../../toonflow-recovery-lock.js';
import { verifyLockedToonflowRecoveryRoute } from '../../toonflow-recovery-route.js';
import { buildToonflowRecoveryQaBinding, signToonflowRecoveryQaProof } from '../../toonflow-recovery-qa-proof.js';
import { createToonflowRecoveryQaSessions } from '../../toonflow-recovery-qa-session.js';
import { readVerifiedToonflowRecoveryQaContext } from '../../toonflow-recovery-preflight.js';
import { createToonflowRecoveryQaService } from '../../toonflow-recovery-qa-store.js';
import { reserveToonflowShippingRecovery } from '../../toonflow-recovery-reservation.js';
import { codingReceipt } from '../../../routes/__tests__/helpers/coding-pathway-receipt.js';

const schema = `toonflow_recovery_${randomUUID().replaceAll('-', '')}`;
const POTETO_UPSTREAM_REVISION = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
const kind = 'toonflow_shipping_recovery_reservation';
let admin;
let pool;

beforeAll(async () => {
  if (DB_DEFAULTS.database === 'cecelia') throw Error('禁止测试连接生产');
  admin = new pg.Client(DB_DEFAULTS);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ ...DB_DEFAULTS, max: 5, options: `-c search_path=${schema} -c statement_timeout=4000` });
  await pool.query(`CREATE TABLE tasks (
    id uuid PRIMARY KEY, status text, task_type text, executor_kind text, claimed_by text, payload jsonb, result jsonb
  ); CREATE TABLE decisions(id uuid PRIMARY KEY);
    CREATE TABLE schema_version(version text PRIMARY KEY, description text, applied_at timestamptz);
    CREATE TABLE initiative_runs(current_task_id uuid, orchestrator_version text);
    CREATE TABLE map_scope_repositories(scope_key text, repo text, adapter_config jsonb);
    CREATE TABLE harness_attempts(id uuid PRIMARY KEY);
    CREATE TABLE map_recovery_contracts(attempt_id uuid);`);
  for (const name of ['059_task_runs.sql', '315_action_receipts_and_decision_review.sql',
    '413_work_routing_receipts.sql', '417_work_routing_anchor_hardening.sql',
    '426_map_repository_and_route_snapshot_authority.sql', '465_work_routing_receipt_supersession.sql']) {
    await pool.query(await readFile(new URL(`../../../../migrations/${name}`, import.meta.url), 'utf8'));
  }
});

afterAll(async () => {
  await pool?.end();
  if (pool) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin?.end();
});

async function fixture({ runStatus = 'failed', taskStatus = 'failed', endedAt = new Date() } = {}) {
  const task = randomUUID(), run = randomUUID();
  const payload = { current_run_id: run, repo: 'zenithjoy-toonflow', work_kind: 'coding_mutation',
    base_repo: 'perfectuser21/zenithjoy-toonflow', base_ref: 'refs/heads/master', base_sha: 'a'.repeat(40),
    branch: 'cp-recovery-fixture', map_scope: ['toonflow_managed_coding'] };
  await pool.query("INSERT INTO tasks(id,status,task_type,executor_kind,claimed_by,payload) VALUES ($1,$2,'codex_dev','external-worker',NULL,$3)", [task, taskStatus, payload]);
  await pool.query('INSERT INTO task_runs(task_id,run_id,status,ended_at) VALUES ($1,$2,$3,$4)', [task, run, runStatus, endedAt]);
  return { task_id: task, run_id: run };
}

async function receipts(task) {
  return (await pool.query('SELECT * FROM action_receipts WHERE action_id=$1 AND kind=$2', [task, kind])).rows;
}

async function reserveFixtureOnly(client, request) {
  await client.query('INSERT INTO action_receipts(action_id,kind,evidence) VALUES ($1,$2,$3)', [
    request.task_id, kind, { old_run_id: request.run_id },
  ]);
}

describe('Toonflow 恢复的 PostgreSQL 行锁', () => {
  it('原任务与旧运行同时锁住；并发一次占位，提交后拒绝重放', async () => {
    const request = await fixture(), unrelated = await fixture();
    const duplicate = vi.fn();
    const result = await withUnreservedToonflowRecovery(pool, request, async ({ client, task, oldRun }) => {
      expect(task.id).toBe(request.task_id);
      expect(oldRun.run_id).toBe(request.run_id);
      await expect(pool.query("UPDATE tasks SET status='completed' WHERE id=$1", [unrelated.task_id])).resolves.toMatchObject({ rowCount: 1 });
      const observer = await pool.connect();
      try {
        await observer.query("SET lock_timeout='100ms'");
        await expect(observer.query('UPDATE tasks SET status=status WHERE id=$1', [request.task_id])).rejects.toMatchObject({ code: '55P03' });
        await expect(observer.query('UPDATE task_runs SET status=status WHERE run_id=$1', [request.run_id])).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await observer.query('RESET lock_timeout');
        observer.release();
      }
      await expect(withUnreservedToonflowRecovery(pool, { ...request, next_head: 'e'.repeat(40) }, duplicate))
        .resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_BUSY' });
      await reserveFixtureOnly(client, request);
      return 'probe';
    });
    expect(result).toBe('probe');
    await expect(withUnreservedToonflowRecovery(pool, request, duplicate)).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_ALREADY_RESERVED' });
    expect(duplicate).not.toHaveBeenCalled();
    expect(await receipts(request.task_id)).toHaveLength(1);
    await expect(pool.query('SELECT status FROM tasks WHERE id=$1', [request.task_id])).resolves.toMatchObject({ rows: [{ status: 'failed' }] });
    await expect(pool.query('SELECT status FROM task_runs WHERE run_id=$1', [request.run_id])).resolves.toMatchObject({ rows: [{ status: 'failed' }] });
  });

  it('旧运行锁被占时立即返回并释放已取得的任务锁', async () => {
    const request = await fixture();
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM task_runs WHERE run_id=$1 FOR UPDATE', [request.run_id]);
      const callback = vi.fn();
      await expect(withUnreservedToonflowRecovery(pool, request, callback))
        .resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_BUSY' });
      expect(callback).not.toHaveBeenCalled();
      await expect(blocker.query('SELECT 1 FROM tasks WHERE id=$1 FOR UPDATE NOWAIT', [request.task_id]))
        .resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('回滚释放两把锁，回滚占位不可重放为已提交', async () => {
    const request = await fixture();
    await expect(withUnreservedToonflowRecovery(pool, request, async ({ client }) => {
      await reserveFixtureOnly(client, request);
      throw Error('fixture rollback');
    })).rejects.toThrow('fixture rollback');
    expect(await receipts(request.task_id)).toHaveLength(0);
    await expect(withUnreservedToonflowRecovery(pool, request, async () => 'retry')).resolves.toBe('retry');
  });

  it('拒绝其他任务的 run、未退出 run、已离开失败状态的任务', async () => {
    const request = await fixture(), other = await fixture(), terminal = await fixture();
    await pool.query('UPDATE tasks SET result=$2 WHERE id=$1', [terminal.task_id, { ship_terminal: {} }]);
    const callback = vi.fn();
    for (const invalid of [{ ...request, run_id: other.run_id },
      await fixture({ runStatus: 'running' }), await fixture({ taskStatus: 'completed' }),
      await fixture({ endedAt: 'infinity' }), terminal]) {
      await expect(withUnreservedToonflowRecovery(pool, invalid, callback)).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED' });
    }
    expect(callback).not.toHaveBeenCalled();
  });
});

async function recoveryFixture() {
  const ids = await fixture();
  const repo = 'perfectuser21/zenithjoy-toonflow', pr = 417;
  const actor = 'fixture-developer', routeId = randomUUID();
  const oldBase = 'a'.repeat(40), oldHead = 'b'.repeat(40), base = 'c'.repeat(40), head = 'd'.repeat(40);
  const url = `https://github.com/${repo}/pull/${pr}`;
  const branch = 'cp-recovery-fixture';
  const request = { ...ids, repo, pr, head: oldHead, base: oldBase, next_head: head, next_base: base };
  const result = codingReceipt(ids.task_id);
  const artifact = { path: '/fixture-evidence', sha256: 'f'.repeat(64) };
  const selection = result.coding_pathway_selection;
  selection.actor = actor;
  selection.source_revision = POTETO_UPSTREAM_REVISION;
  Object.assign(result.coding_pathway_verification, { actor, source_revision: selection.source_revision, pr_url: url,
    head_sha: oldHead, evidence: [{ criterion: selection.acceptance[0], ref: artifact.path, sha256: artifact.sha256 }] });
  result.ship_candidate = { schema_version: 1, task_id: ids.task_id, stage: 'candidate', actor, repo, pr_number: pr,
    head_sha: oldHead, pr_url: url, pr_state: 'OPEN', merged: false, evidence: [artifact] };
  result.coding_pathway_prep_prd = { schema_version: 1, ...ids, actor, prd: '保留冻结需求', next_steps: [] };
  await pool.query("UPDATE tasks SET result=$2,payload=payload || jsonb_build_object('routing_receipt_id',$3::text,'change_kind','bugfix') WHERE id=$1",
    [ids.task_id, result, routeId]);
  const worker = { ...ids, machine_id: 'us-mac-m4', account_id: 'team6', repo, branch };
  await pool.query('UPDATE task_runs SET context=$2 WHERE run_id=$1', [
    ids.run_id, { source: 'executor', executor: 'codex-bridge', task_type: 'codex_dev',
      coding_launch: { ...worker, schema_version: 'fleet-coding-start/v1', status: 'accepted' } },
  ]);

  const key = generateKeyPairSync('ed25519');
  const native = verdict => ({ thread_id: randomUUID(), events_sha256: '1'.repeat(64), verdict });
  const output = observation => ({ observation, sha256: '2'.repeat(64) });
  const attestation = { schema_version: 'poteto-independent-e2e/v1', task_id: ids.task_id, repo, pr, base, head,
    development_run_id: ids.run_id, development_actor: actor, qa_run_id: randomUUID(), qa_actor: 'fixture-independent-qa',
    playbook: selection.playbook, source_revision: selection.source_revision, verdict: 'PASS',
    codex: { base: native('FAIL'), head: native('PASS') },
    evidence: [{ criterion: selection.acceptance[0], input_sha256: '3'.repeat(64), base: output('缺少标题'), head: output('出现标题') }] };
  const auth = { actor: 'fixture-release-owner', authorization_id: randomUUID() };
  const issuedAt = Date.now();
  const approval = { ...auth, session_id: randomUUID(), issued_at: issuedAt, expires_at: issuedAt + 120_000,
    worker: { machine_id: 'us-mac-m4', account_id: 'team6', profile_id: 'managed-coding-toonflow-qa', qa_actor: attestation.qa_actor } };
  const { rows: [taskRow] } = await pool.query('SELECT * FROM tasks WHERE id=$1', [ids.task_id]);
  const identity = { ...ids, status: 'identity_verified', repo, pr, url, head, base, actor, branch, old_head: oldHead,
    old_base: oldBase, frozen_pending_criteria: [] };
  const scope = { status: 'change_scope_verified', identity, paths: ['CONTRIBUTING.md'] };
  const binding = buildToonflowRecoveryQaBinding({ task: taskRow, identity, scope, routeId }, request);
  const envelope = (patch = {}, approved = approval) =>
    signToonflowRecoveryQaProof({ binding, approval: approved, claims: { ...attestation, ...patch } }, key.privateKey);
  const ordinaryEnvelope = () => {
    const body = Buffer.from(JSON.stringify(attestation));
    return { body: body.toString('base64url'), signature: sign(null, body, key.privateKey).toString('base64url') };
  };

  const revisions = [oldBase, oldHead, base, head];
  const deltas = ['10', '11', '10', '11'];
  const readGitHub = vi.fn(async path => {
    const compare = revisions.find(revision => path.startsWith(`/repos/${repo}/compare/${revision}...`));
    if (compare) return { status: 'ahead', ahead_by: 1, behind_by: 0, base_commit: { sha: compare }, merge_base_commit: { sha: compare } };
    const revision = revisions.find(value => path === `/repos/${repo}/git/commits/${value}`);
    if (revision) return { sha: revision, tree: { sha: '5'.repeat(39) + revisions.indexOf(revision) } };
    const match = /trees\/(5{39}([0-3]))\?recursive=1$/.exec(path);
    if (match) return { sha: match[1], truncated: false, tree: [
      { path: 'CONTRIBUTING.md', type: 'blob', mode: '100644', sha: deltas[Number(match[2])].padStart(40, '0') },
    ] };
    throw Error('wrong scope');
  });
  const deps = { authorization: vi.fn(async () => auth), verifyRoute: vi.fn(async () => routeId), publicKey: key.publicKey,
    inspectRun: vi.fn(async () => ({ ...worker, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 12, signal: null })),
    verifyPull: vi.fn(async () => true), readGitHub };
  const reserve = (proof = envelope(), next = request) => reserveToonflowShippingRecovery(pool, next, proof, deps);
  return { ...ids, request, result, routeId, url, branch, deps, auth, approval, attestation, envelope, ordinaryEnvelope, deltas, reserve, signingKey: key.privateKey };
}

describe('Toonflow 恢复动作回执真实写入', () => {
  it('按原任务和 PR 只登记 pending，占位 UUID 独一，原任务和旧 Run 保持字节一致', async () => {
    const f = await recoveryFixture(), other = await recoveryFixture();
    const snapshot = async () => (await pool.query(`SELECT to_jsonb(t) AS task, to_jsonb(r) AS run
      FROM tasks t JOIN task_runs r ON r.task_id=t.id WHERE t.id=$1`, [f.task_id])).rows;
    const original = await snapshot();
    const saved = await f.reserve();
    expect(saved).toMatchObject({ status: 'reserved', receipt_id: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    expect(saved.recovery_run_id).toBe(saved.receipt_id);
    expect(saved.recovery_run_id).not.toBe(f.run_id);
    expect((await other.reserve()).recovery_run_id).not.toBe(saved.recovery_run_id);
    await expect(receipts(f.task_id)).resolves.toMatchObject([{
      id: saved.receipt_id, action_id: f.task_id, target: f.url, receipt_status: 'pending',
      evidence: { task_id: f.task_id, original_run_id: f.run_id, recovery_run_id: saved.recovery_run_id,
        repo: f.request.repo, pr: f.request.pr, base: f.request.next_base, head: f.request.next_head,
        routing_receipt_id: f.routeId, authorization_id: f.auth.authorization_id, authorized_actor: f.auth.actor,
        qa_run_id: f.attestation.qa_run_id, frozen_evidence_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    }]);
    expect(await snapshot()).toEqual(original);
    await pool.query("UPDATE action_receipts SET receipt_status='timeout' WHERE action_id=$1", [f.task_id]);
    await expect(f.reserve()).resolves.toMatchObject({ status: 'blocked', code: 'TOONFLOW_RECOVERY_ALREADY_RESERVED' });
  });

  it('并发碰撞只占一次，授权前后修改冻结事实会拒绝', async () => {
    const f = await recoveryFixture();
    let release, entered;
    const available = new Promise(resolve => { release = resolve; });
    const routed = new Promise(resolve => { entered = resolve; });
    f.deps.verifyRoute.mockImplementationOnce(async () => { entered(); await available; return f.routeId; });
    const first = f.reserve();
    try {
      await Promise.race([routed, first]);
      await expect(f.reserve()).resolves.toMatchObject({ status: 'blocked', code: 'TOONFLOW_RECOVERY_BUSY' });
    } finally {
      release();
    }
    await expect(first).resolves.toMatchObject({ status: 'reserved' });
    expect(await receipts(f.task_id)).toHaveLength(1);

    const changed = await recoveryFixture();
    changed.deps.verifyPull.mockImplementationOnce(async () => {
      await pool.query("UPDATE tasks SET result=result || '{\"observer\":true}'::jsonb WHERE id=$1", [changed.task_id]);
      return true;
    });
    await expect(changed.reserve()).resolves.toMatchObject({ status: 'blocked', code: 'TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED' });
    expect(await receipts(changed.task_id)).toHaveLength(0);
  });

  it('实际 INSERT 后的回执变更会使读回失败并回滚', async () => {
    const f = await recoveryFixture();
    await pool.query(`CREATE FUNCTION alter_recovery_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.evidence=NEW.evidence || '{"unexpected":true}'::jsonb; RETURN NEW; END $$;
      CREATE TRIGGER fixture_alter_reservation BEFORE INSERT ON action_receipts
      FOR EACH ROW EXECUTE FUNCTION alter_recovery_reservation();`);
    try {
      await expect(f.reserve()).rejects.toThrow('TOONFLOW_RECOVERY_RESERVATION_READBACK_FAILED');
      expect(await receipts(f.task_id)).toHaveLength(0);
    } finally {
      await pool.query('DROP TRIGGER fixture_alter_reservation ON action_receipts; DROP FUNCTION alter_recovery_reservation()');
    }
    await expect(f.reserve()).resolves.toMatchObject({ status: 'reserved' });
  });

  it.each([
    ['无签名', f => f.reserve(null), 'TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED'],
    ['错误签名', f => f.reserve({ ...f.envelope(), signature: 'A'.repeat(86) }), 'TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED'],
    ['普通合并签名', f => f.reserve(f.ordinaryEnvelope()), 'TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED'],
    ['签发许可过期', f => f.reserve(f.envelope({}, { ...f.approval, expires_at: f.approval.issued_at })), 'TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED'],
    ['同任务但预约授权 UUID 不同', f => {
      f.deps.authorization.mockResolvedValue({ ...f.auth, authorization_id: randomUUID() });
      return f.reserve();
    }, 'TOONFLOW_RECOVERY_AUTHORIZATION_REQUIRED'],
    ['旧 HEAD 的真实签名', f => f.reserve(f.envelope({ head: f.request.head })), 'TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED'],
    ['错旧 Run 的真实签名', f => f.reserve(f.envelope({ development_run_id: randomUUID() })), 'TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED'],
    ['错冻结验收', f => f.reserve(f.envelope({ evidence: [] })), 'TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED'],
    ['同路径补丁夹带', f => { f.deltas[3] = '12'; return f.reserve(); }, 'TOONFLOW_RECOVERY_CHANGE_SCOPE_MISMATCH'],
    ['最终 GitHub PR 已前移', f => { f.deps.verifyPull.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false); return f.reserve(); }, 'TOONFLOW_RECOVERY_GITHUB_MISMATCH'],
    ['授权未配置', f => { delete f.deps.authorization; return f.reserve(); }, 'TOONFLOW_RECOVERY_AUTHORITY_UNAVAILABLE'],
    ['授权拒绝', f => { f.deps.authorization.mockResolvedValue(null); return f.reserve(); }, 'TOONFLOW_RECOVERY_AUTHORIZATION_REQUIRED'],
    ['路由错绑', f => { f.deps.verifyRoute.mockResolvedValue(randomUUID()); return f.reserve(); }, 'TOONFLOW_RECOVERY_ROUTE_REQUIRED'],
  ])('拒绝%s且不落库', async (_name, run, code) => {
    const f = await recoveryFixture();
    await expect(run(f)).resolves.toEqual({ status: 'blocked', code });
    expect(await receipts(f.task_id)).toHaveLength(0);
  });
});


async function insertRoute(fixture, {
  routeId = fixture.routeId, branch = fixture.branch, generation = 1, supersedes = null,
  orchestrator = 'codex-bridge', mapScope = ['toonflow_managed_coding'], sourceId = fixture.task_id,
} = {}) {
  await pool.query(`
    INSERT INTO work_routing_receipts (id, task_id, source, source_id, work_kind, change_kind, pipeline,
      canonical_task_type, default_execution_profile, repo, map_scope, orchestrator, router_version,
      route_reason, evidence, anchor_generation, supersedes_receipt_id, map_scope_validation_version)
    VALUES ($1,$2,'fixture',$3,'coding_mutation','bugfix','agent_development','codex_dev','hotfix-v1',
      'zenithjoy-toonflow',$4,$5,'work-router-v1','fixture',$6,$7,$8,'active-business-node-v1')`,
  [routeId, fixture.task_id, sourceId, JSON.stringify(mapScope), orchestrator,
    { base_sha: fixture.request.base, base_ref: 'refs/heads/master', branch }, generation, supersedes]);
}

describe('Toonflow 恢复核对并锁住原保护路由', () => {
  it('原路由当前有效且被锁，预约回执记录同一 routing receipt', async () => {
    const f = await recoveryFixture();
    await insertRoute(f);
    f.deps.verifyRoute = async (...args) => {
      const route = await verifyLockedToonflowRecoveryRoute(...args);
      const observer = await pool.connect();
      try {
        await observer.query('BEGIN');
        await expect(observer.query('SELECT id FROM work_routing_receipts WHERE id=$1 FOR KEY SHARE NOWAIT',
          [f.routeId])).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await observer.query('ROLLBACK');
        observer.release();
      }
      return route;
    };
    await expect(f.reserve()).resolves.toMatchObject({ status: 'reserved' });
    await expect(receipts(f.task_id)).resolves.toMatchObject([{ evidence: { routing_receipt_id: f.routeId } }]);
  });

  it.each([
    ['缺路由', async () => {}],
    ['错分支', f => insertRoute(f, { branch: 'cp-wrong' })],
    ['错执行器', f => insertRoute(f, { orchestrator: 'headed-session' })],
    ['错地图范围', f => insertRoute(f, { mapScope: ['other'] })],
    ['已被接班', async f => {
      await insertRoute(f);
      await insertRoute(f, { routeId: randomUUID(), generation: 2, supersedes: f.routeId });
    }],
    ['原单另有未接班路由', async f => {
      await insertRoute(f, { routeId: randomUUID(), sourceId: randomUUID() });
      await insertRoute(f);
    }],
    ['同单另有 V2 执行', async f => {
      await insertRoute(f);
      await pool.query("INSERT INTO initiative_runs VALUES ($1,'v2')", [f.task_id]);
    }],
  ])('拒绝%s且未占位', async (_title, seed) => {
    const f = await recoveryFixture();
    f.deps.verifyRoute = verifyLockedToonflowRecoveryRoute;
    await seed(f);
    await expect(f.reserve()).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_ROUTE_REQUIRED' });
    expect(f.deps.authorization).not.toHaveBeenCalled();
    expect(await receipts(f.task_id)).toHaveLength(0);
  });
});


it('签前从真实 PG 读取原路由，用一次性许可签发后才允许预约', async () => {
  const f = await recoveryFixture();
  const runQa = vi.fn(async () => f.attestation);
  const worker = f.approval.worker;
  const service = createToonflowRecoveryQaSessions({ worker, signingKey: f.signingKey, runQa,
    authorize: async () => ({ ...f.auth, expires_at: f.approval.expires_at }),
    resolveVerifiedContext: request => readVerifiedToonflowRecoveryQaContext(pool, request, f.deps),
  });
  await expect(service.create(f.request, f.auth.authorization_id, worker)).resolves.toMatchObject({ status: 'blocked' });
  expect(runQa).not.toHaveBeenCalled();
  await insertRoute(f);
  const permit = await service.create(f.request, f.auth.authorization_id, worker);
  expect(permit.status).toBe('ready');
  const signed = await service.consume(permit.session_id, worker);
  expect(signed.status).toBe('signed');
  expect(await receipts(f.task_id)).toHaveLength(0);
  f.deps.verifyRoute = verifyLockedToonflowRecoveryRoute;
  await expect(f.reserve(signed.envelope)).resolves.toMatchObject({ status: 'reserved' });
  await expect(receipts(f.task_id)).resolves.toMatchObject([{ evidence: { qa_session_id: permit.session_id } }]);
  expect(runQa).toHaveBeenCalledTimes(1);
});


it('受保护许可跨服务重启仅能领取一次，签发前后原任务仍为 failed', async () => {
  const f = await recoveryFixture();
  await insertRoute(f);
  const settings = { ...f.deps, worker: f.approval.worker, operator: f.auth.actor, authorizeWorker: async (db, _worker, operation) => operation(db) };
  const createService = () => createToonflowRecoveryQaService(pool, settings);
  const issued = await createService().open({ request: f.request, authorization_id: f.auth.authorization_id });
  expect(issued).toMatchObject({ status: 'ready', authorization_id: f.auth.authorization_id });
  const pin = { session_id: issued.session_id, authorization_id: issued.authorization_id };
  await expect(createService().open({ request: f.request, authorization_id: f.auth.authorization_id }))
    .resolves.toEqual(issued);
  const claims = await Promise.all([createService().consume(pin), createService().consume(pin)]);
  expect(claims.map(item => item.status).sort()).toEqual(['blocked', 'claimed']);
  const claimed = claims.find(item => item.status === 'claimed');
  await expect(createService().revalidate(pin)).resolves.toMatchObject({ status: 'current', approval: claimed.approval });
  await expect(createService().consume(pin)).resolves.toMatchObject({ status: 'blocked' });
  const envelope = signToonflowRecoveryQaProof({ ...claimed, claims: f.attestation }, f.signingKey);
  const saved = await createService().result({ ...pin, envelope });
  expect(saved).toMatchObject({ status: 'reserved', ...pin });
  await expect(createService().result({ ...pin, envelope })).resolves.toEqual(saved);
  await expect(createService().result({ ...pin, envelope: { ...envelope, signature: 'A'.repeat(86) } }))
    .resolves.toMatchObject({ status: 'blocked' });
  await expect(pool.query('SELECT status FROM tasks WHERE id=$1', [f.task_id])).resolves.toMatchObject({ rows: [{ status: 'failed' }] });
  expect(await receipts(f.task_id)).toHaveLength(1);
});


it('目录授权在提交前被撤销时，许可和领取都不写入', async () => {
  const f = await recoveryFixture();
  await insertRoute(f);
  const authority = vi.fn(async (db, _worker, action) => action(db));
  const service = createToonflowRecoveryQaService(pool, { ...f.deps, worker: f.approval.worker,
    operator: f.auth.actor, authorizeWorker: authority });
  const input = { request: f.request, authorization_id: f.auth.authorization_id };
  authority.mockImplementationOnce(async (_db, _worker, action) => action(pool)).mockResolvedValueOnce(false);
  await expect(service.open(input)).resolves.toMatchObject({ status: 'blocked' });
  expect((await pool.query('SELECT id FROM action_receipts WHERE id=$1', [f.auth.authorization_id])).rowCount).toBe(0);
  const granted = await service.open(input);
  expect(granted.status).toBe('ready');
  const pin = { session_id: granted.session_id, authorization_id: granted.authorization_id };
  authority.mockImplementationOnce(async (_db, _worker, action) => action(pool)).mockResolvedValueOnce(false);
  await expect(service.consume(pin)).resolves.toMatchObject({ status: 'blocked' });
  const beforeRetry = (await pool.query("SELECT evidence->>'state' AS state FROM action_receipts WHERE id=$1", [pin.authorization_id])).rows;
  expect(beforeRetry).toEqual([{ state: 'ready' }]);
  await expect(service.consume(pin)).resolves.toMatchObject({ status: 'claimed' });
});
