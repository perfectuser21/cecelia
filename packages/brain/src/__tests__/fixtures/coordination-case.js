import { goalFixture } from './notion-goal-case.js'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { it, expect, vi } from 'vitest'
import { foundationHttpFixture } from './workflow-foundation-http.js'
import { tenantBoard, boardCounts, tickTenant } from '../../workflow-foundation/coordination-board.js'
import { tickOrganizations, dispatchRole } from '../../workflow-foundation/coordination-runtime.js'
import { claimFoundationTask } from '../../workflow-foundation/claim.js'
import fs from 'node:fs'
import path from 'node:path'
import { appServerFixture } from '../../../scripts/commander-workflow/__tests__/app-server-fixture.mjs'

it('经营协作：同名客户任务隔离，真实登记和领取，恢复、暂停、交付和拒绝串单', async () => {
  const fixture = await foundationHttpFixture({ nativeChallenge: true, nativeVerifier: false })
  const { pool } = fixture
  try {
    await pool.query(
      readFileSync(new URL('../../../migrations/568_tenant_coordination.sql', import.meta.url), 'utf8'),
    )
    fixture.definition.runtime.input_schema = {
      type: 'object',
      properties: { coordination: { type: 'object' } },
      required: ['coordination'],
      additionalProperties: false,
    }
    const { registration, release } = await fixture.publish({ environment: 'production' })
    const role = { workflow_id: registration.workflow_id, release_id: release.id }
    const machine_id = 'fixture-host'
    const registry = ['a', 'b'].map((tenant_id) => ({
      tenant_id,
      machine_id,
      manager: role,
      departments: { sales: { head: role, workflows: { count: role } } },
    }))
    vi.stubEnv('CECELIA_COORDINATION_ORGS', JSON.stringify(registry))
    const a = tenantBoard(pool, registry, 'a'),
      b = tenantBoard(pool, registry, 'b')
    const id = randomUUID(),
      goal = {
        request_id: id,
        goal: 'a-only',
        department: 'sales',
        due_at: new Date(Date.now() + 600000).toISOString(),
      }
    await a.open(goal)
    await expect(b.read(id)).rejects.toThrow('coordination_not_found')
    await expect(a.open({ ...goal, tenant_id: 'b' })).rejects.toThrow()
    await expect(a.open({ ...goal, goal: 'changed' })).rejects.toThrow('coordination_request_conflict')
    await b.open({ ...goal, goal: 'b-only' })
    await Promise.all([tickOrganizations(pool), tickOrganizations(pool)])
    expect(
      (await pool.query("SELECT id FROM tasks WHERE payload->>'source'='foundation_coordination'")).rowCount,
    ).toBe(2)
    const b1 = await b.read(id)
    expect(b1.task_id).toBeTruthy()
    // 系统暂停仍然保留原领取入口，恢复后继续同一任务。
    await pool.query("UPDATE tasks SET status='paused' WHERE id=$1", [b1.task_id])
    expect(await tickTenant(pool, registry, 'b', dispatchRole)).toBe('waiting')
    expect(await b.read(id)).toMatchObject({ task_id: b1.task_id, phase: 'manager', version: b1.version })
    await pool.query("UPDATE tasks SET status='queued' WHERE id=$1", [b1.task_id])
    const paused = await b.pause(id, b1.version, true)
    const claim = (task_id) => claimFoundationTask(pool, { machine_id, task_id })
    expect((await claim(b1.task_id)).job).toBeNull()
    await expect(b.pause(id, b1.version, false)).rejects.toThrow('coordination_version_conflict')
    const tick = () => tickTenant(pool, registry, 'a', dispatchRole)
    async function terminal(row, action) {
      const { job } = await claim(row.task_id)
      expect(job.tenant_id).toBe('a')
      expect(job.input.coordination.goal).toBe('a-only')
      await pool.query(
        "UPDATE task_runs SET status='success',ended_at=now() WHERE task_id=$1 AND run_id=$2",
        [job.task_id, job.run_id],
      )
      const receipt = {
        task_id: job.task_id,
        run_id: job.run_id,
        status: 'completed',
        summary: '完成',
        deliveries: [{ activity_key: 'result', outputs: { handoff: action } }],
        evidence: [{ ref: 'tenant-a:verified' }],
      }
      await pool.query("UPDATE tasks SET status='completed',result=result||$2::jsonb WHERE id=$1", [
        job.task_id,
        { foundation_result: { workflow_result: receipt } },
      ])
    }
    for (const [phase, action] of [
      ['manager', 'delegate'],
      ['head', 'assign'],
      ['work', 'deliver'],
      ['review', 'accept'],
      ['report', 'close'],
    ]) {
      let row = await tenantBoard(pool, registry, 'a').read(id)
      expect(row.phase).toBe(phase)
      if (!row.task_id) {
        await tick()
        row = await a.read(id)
      }
      await terminal(row, { action, summary: '合格', ...(action === 'assign' ? { workflow: 'count' } : {}) })
      await tick()
    }
    expect((await a.read(id)).phase).toBe('done')
    expect(await tick()).toBe('idle')
    expect(await b.read(id)).toEqual(paused)
    expect(JSON.stringify(await boardCounts(pool))).not.toContain('a-only')
    await b.pause(id, paused.version, false)
    const { job } = await claim(b1.task_id)
    expect(job.input.coordination.goal).toBe('b-only')
    expect(job.tenant_id).toBe('b')
    expect(JSON.stringify(job.input)).not.toContain('tenant-a')
    const expired = randomUUID()
    await a.open({ ...goal, request_id: expired, due_at: '2020-01-01T00:00:00Z' })
    expect(await tick()).toBe('escalated')
    expect((await a.read(expired)).reason).toBe('deadline')
    const retry = randomUUID()
    await a.open({ ...goal, request_id: retry })
    await expect(
      tickTenant(pool, registry, 'a', async () => {
        throw Error('temporary')
      }),
    ).rejects.toThrow('temporary')
    expect((await a.read(retry)).task_id).toBeNull()
    expect(await tick()).toBe('manager')
    const changed = structuredClone(registry)
    changed[0].machine_id = 'different'
    expect(await tickTenant(pool, changed, 'a', dispatchRole)).toBe('escalated')
    expect((await a.read(retry)).reason).toBe('organization_changed')
  } finally {
    vi.unstubAllEnvs()
    await fixture.close()
  }
}, 30000)

function installRoleFixture(fixture) {
  const home = path.join(fs.realpathSync(fixture.root), 'coordination-fixture')
  fs.mkdirSync(home, { mode: 0o700 })
  fs.writeFileSync(
    path.join(home, 'auth.json'),
    JSON.stringify({
      auth_mode: 'apikey',
      OPENAI_API_KEY: 'fixture-credential',
    }),
    { mode: 0o600 },
  )
  const command = path.join(home, 'codex.cjs')
  const server = appServerFixture(`
   const {task_id,run_id,input}=JSON.parse(fs.readFileSync('../frozen/workflow-run-input.json'));
   const {phase,history}=input.coordination;
   const action={manager:'delegate',head:'assign',work:'deliver',review:'accept',report:'close'}[phase];
   const handoff={action,summary:'已核验'+phase,...(phase==='head'?{workflow:'count'}:{})};
   if(phase==='review')assert(history.at(-1).reply.evidence.length);
   fs.writeFileSync('run-review.json',JSON.stringify({task_id,run_id,goal_met:true,issues:[],suggestion:'按阶段核验'}));
   fs.writeFileSync('workflow-result.json',JSON.stringify({task_id,run_id,status:'completed',
     summary:handoff.summary,evidence:[{ref:'fixture:'+run_id}],deliveries:[{activity_key:'digest',outputs:{handoff}}]}));
   finishTurn();
 `)
  fs.writeFileSync(command, '#!/usr/bin/env node\n' + server, { mode: 0o700 })
  const file = path.join(fixture.root, 'worker.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(file)),
      codex_auth: { mode: 'api-only', home },
      codex_command: command,
    }),
  )
}

it.each(['直接', 'Notion'])(
  '经营协作：%s 单次提交通过真实 Worker、DBOS、运行账本和接续调度返回经理',
  async (entry) => {
    const fixture = await foundationHttpFixture({ nativeChallenge: true, nativeVerifier: false })
    const { pool } = fixture
    try {
      await pool.query(
        readFileSync(new URL('../../../migrations/568_tenant_coordination.sql', import.meta.url), 'utf8'),
      )
      fixture.definition.runtime.input_schema = {
        type: 'object',
        properties: { coordination: { type: 'object' } },
        required: ['coordination'],
        additionalProperties: false,
      }
      const { registration, release } = await fixture.publish({ environment: 'production' })
      const role = { workflow_id: registration.workflow_id, release_id: release.id }
      const registry = [
        {
          tenant_id: 'pilot',
          machine_id: 'fixture-host',
          manager: role,
          departments: { sales: { head: role, workflows: { count: role } } },
        },
      ]
      vi.stubEnv('CECELIA_COORDINATION_ORGS', JSON.stringify(registry))
      installRoleFixture(fixture)
      const board = tenantBoard(pool, registry, 'pilot')
      let id = randomUUID()
      const goal = entry === 'Notion' ? goalFixture(pool) : null
      if (goal) {
        await goal.sync()
        goal.page.last_edited_by = { id: randomUUID() }
        await goal.sync()
        const { rows } = await pool.query('SELECT * FROM tenant_coordination')
        expect(rows).toHaveLength(1)
        expect(JSON.parse(rows[0].goal)).toMatchObject({ 目标数: 100, 正文: '仅试算' })
        id = rows[0].request_id
      } else {
        await board.open({
          request_id: id,
          department: 'sales',
          goal: '只读试算',
          due_at: new Date(Date.now() + 600000).toISOString(),
        })
      }
      for (let step = 0; step < 12; step++) {
        const status = await tickOrganizations(pool)
        const row = await board.read(id)
        expect(status.errors).toBeUndefined()
        expect(row.reason).toBeNull()
        if (row.phase === 'done') break
        if (row.task_id) {
          const execution = await fixture.worker(row.task_id).done
          expect(execution, JSON.stringify(execution)).toMatchObject({ code: 0 })
        }
      }
      const row = await board.read(id)
      expect(row.phase).toBe('done')
      if (goal) {
        await goal.sync()
        expect(goal.status.at(-1)).toEqual(['交接完成', '已核验report'])
      }
      expect(row.history.filter((e) => e.reply).map((e) => e.reply.action)).toEqual([
        'delegate',
        'assign',
        'deliver',
        'accept',
        'close',
      ])
      expect(
        (
          await pool.query(
            "SELECT * FROM task_runs r JOIN tasks t ON r.task_id=t.id WHERE t.tenant_id='pilot' AND r.status='success'",
          )
        ).rowCount,
      ).toBe(5)
    } finally {
      vi.unstubAllEnvs()
      await fixture.close()
    }
  },
  120000,
)

it('经理确认：负责人提供参数，内部确认后按登记版本领单，通用交付可复核', async () => {
  const fixture = await foundationHttpFixture({ nativeChallenge: true, nativeVerifier: false })
  const { pool } = fixture
  try {
    await pool.query(
      readFileSync(new URL('../../../migrations/568_tenant_coordination.sql', import.meta.url), 'utf8'),
    )
    fixture.definition.runtime.input_schema = {
      type: 'object',
      properties: { coordination: { type: 'object' }, challenge: { type: 'string' } },
      required: [],
      additionalProperties: false,
    }
    const { registration, release } = await fixture.publish({ environment: 'production' })
    const role = { workflow_id: registration.workflow_id, release_id: release.id }
    const machine_id = 'fixture-host'
    const registry = [
      {
        tenant_id: 'a',
        machine_id,
        manager: role,
        departments: { sales: { head: role, workflows: { count: role } } },
      },
    ]
    const source = {
      source_database_id: randomUUID(),
      source_tenant_id: 'team',
      tenant_id: 'a',
      since: '2025-01-01T00:00:00Z',
      workflows: [
        {
          ...role,
          key: 'count',
          manager: 'confirm',
          phrases: ['核算'],
          fields: [{ path: 'challenge', label: '目标', type: 'text', required: true }],
        },
      ],
    }
    vi.stubEnv('CECELIA_COORDINATION_ORGS', JSON.stringify(registry))
    vi.stubEnv('CECELIA_ENTERPRISE_INTAKE', JSON.stringify([source]))
    const board = tenantBoard(pool, registry, 'a')
    const id = randomUUID()
    await board.open({
      request_id: id,
      department: 'sales',
      goal: '核算',
      due_at: new Date(Date.now() + 600000).toISOString(),
    })
    const tick = () => tickTenant(pool, registry, 'a', dispatchRole)
    const claim = (task_id) => claimFoundationTask(pool, { machine_id, task_id })
    const work = { challenge: '核算本月' }
    for (const phase of ['manager', 'head', 'work']) {
      expect(await tick()).toBe(phase)
      const row = await board.read(id)
      if (phase === 'work') {
        vi.stubEnv('CECELIA_ENTERPRISE_INTAKE', '[]')
        expect((await claim(row.task_id)).job).toBeNull()
        vi.stubEnv('CECELIA_ENTERPRISE_INTAKE', JSON.stringify([source]))
      }
      const { job } = await claim(row.task_id)
      if (phase === 'head')
        expect(job.input.coordination.workflow_fields.count).toEqual(source.workflows[0].fields)
      if (phase === 'work') {
        expect(job.input).toMatchObject({ ...work, run_tag: job.run_id })
        expect(job.input).not.toHaveProperty('coordination')
      }
      const outputs = {
        manager: { handoff: { action: 'delegate', summary: '核算' } },
        head: { handoff: { action: 'assign', summary: '按月', workflow: 'count', input: work } },
        work: { digest: '结果' },
      }[phase]
      await pool.query(
        "UPDATE task_runs SET status='success',ended_at=now() WHERE task_id=$1 AND run_id=$2",
        [job.task_id, job.run_id],
      )
      await pool.query("UPDATE tasks SET status='completed',result=result||$2::jsonb WHERE id=$1", [
        job.task_id,
        {
          foundation_result: {
            workflow_result: {
              task_id: job.task_id,
              run_id: job.run_id,
              status: 'completed',
              summary: '已核算',
              deliveries: [{ activity_key: 'digest', outputs }],
              evidence: [{ ref: 'a:verified' }],
            },
          },
        },
      ])
      await tick()
      if (phase !== 'head') continue
      const pending = await board.read(id)
      expect(pending.reason).toBe('awaiting_confirmation')
      expect(await tick()).toBe('idle')
      const other = randomUUID()
      await board.open({
        request_id: other,
        department: 'sales',
        goal: '下一单',
        due_at: new Date(Date.now() + 600000).toISOString(),
      })
      expect(await tick()).toBe('manager')
      await board.pause(other, (await board.read(other)).version, true)
      const path = '/workflow-foundation/coordination/a/' + id + '/confirm'
      const body = { version: pending.version, plan_digest: pending.history.at(-1).plan_digest }
      expect((await fixture.request(path, body, { auth: false })).status).toBe(401)
      const replies = await Promise.all([fixture.request(path, body), fixture.request(path, body)])
      expect(replies.map((r) => r.status)).toEqual([200, 200])
      expect((await board.read(id)).version).toBe(pending.version + 1)
    }
    expect((await board.read(id)).phase).toBe('review')
  } finally {
    vi.unstubAllEnvs()
    await fixture.close()
  }
}, 30000)
