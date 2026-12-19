import { receiveCommanderEvent } from '../commander-v2-feedback.js';
import { archiveProof } from './fixtures/commander-archive-proof.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { reconcileCommanderTask } from '../commander-v2-control.js';

function fixture() {
  const taskId = randomUUID();
  const runId = `wfd-${randomUUID()}`;
  const envelope = { protocol: 'commander-v2', task_id: taskId, run_id: runId, attempt: 1, owner_epoch: 1 };
  // 真实历史记录冻结了宿主与运行目录，但并不一定包含后续引入的 runtime_root。
  const location = { ssh_target: 'worker@recorded-host', run_directory: `~/wf-agent-runs/${runId}` };
  const control = { envelope, execution_location: location, phase: 'blocked', execution_stopped: false, last_seq: 0 };
  const task = { id: taskId, status: 'in_progress', payload: { commander_protocol: 'commander-v2' },
    result: { workflow_control: control } };
  const db = { query: vi.fn(async (sql) => ({ rows: sql.startsWith('SELECT * FROM tasks') ? [structuredClone(task)] : [] })),
    release: vi.fn() };
  const pool = { query: db.query, connect: async () => db };
  const sshProbe = vi.fn(async () => JSON.stringify({ protocol: 'commander-v2', run_id: runId,
    execution_stopped: false, events: [] }));
  const releaseLease = vi.fn(), releaseLock = vi.fn();
  return { taskId, runId, envelope, location, control, task, db, pool, sshProbe, releaseLease, releaseLock };
}

describe('历史 Commander 对账执行宿主冻结', () => {
  it('旧信封无位置时使用持久控制记录中的固定宿主，不回落当前 primary', async () => {
    const f = fixture();
    const before = structuredClone(f.envelope);
    await reconcileCommanderTask(f.pool, f.taskId, { target: 'changed-primary', sshProbe: f.sshProbe,
      releaseLease: f.releaseLease, releaseLock: f.releaseLock });
    expect(f.sshProbe).toHaveBeenCalledTimes(1);
    expect(f.sshProbe.mock.calls[0][0].at(-2)).toBe('worker@recorded-host');
    const command = f.sshProbe.mock.calls[0][0].at(-1);
    expect(command).toContain(f.runId);
    expect(command).not.toMatch(/openclaw|wf-status|wf-v2/);
    expect(f.task.status).toBe('in_progress');
    expect(f.envelope).toEqual(before);
    expect(f.releaseLease).not.toHaveBeenCalled();
    expect(f.releaseLock).not.toHaveBeenCalled();
  });

  it('新信封与控制记录一致时使用冻结的候选位置', async () => {
    const f = fixture();
    const root = '~/.local/share/zenithjoy/phone-candidates/' + 'a'.repeat(40) + '/runtime/commander';
    f.envelope.execution_location = { ...f.location, runtime_root: root };
    f.control.execution_location = { ...f.envelope.execution_location };
    const before = structuredClone(f.envelope);
    await reconcileCommanderTask(f.pool, f.taskId, { target: 'changed-primary', sshProbe: f.sshProbe });
    expect(f.sshProbe).toHaveBeenCalledTimes(1);
    expect(f.sshProbe.mock.calls[0][0].at(-2)).toBe('worker@recorded-host');
    expect(f.sshProbe.mock.calls[0][0].at(-1)).toBe(`${root}/wf-status.sh ${f.runId}`);
    expect(f.envelope).toEqual(before);
  });

  it.each([
    ['缺少位置', () => undefined],
    ['参数不能作为宿主', location => ({...location, ssh_target: '-V'})],
    ['空宿主', (location) => ({ ...location, ssh_target: '' })],
    ['非法宿主', (location) => ({ ...location, ssh_target: 'invalid host' })],
    ['运行目录与原运行不符', (location) => ({ ...location, run_directory: '~/wf-agent-runs/wfd-other' })],
    ['运行根不合法', (location) => ({ ...location, runtime_root: '/tmp/untrusted' })],
    ['缺少信封来源时使用候选运行根', (location) => ({ ...location, runtime_root: '~/.local/share/zenithjoy/phone-candidates/' + 'a'.repeat(40) + '/runtime/commander' })],
  ])('旧信封%s时不得发 SSH', async (_name, badLocation) => {
    const f = fixture();
    f.control.execution_location = badLocation(f.location);
    await reconcileCommanderTask(f.pool, f.taskId, { target: 'changed-primary', sshProbe: f.sshProbe,
      releaseLease: f.releaseLease, releaseLock: f.releaseLock });
    expect(f.sshProbe).not.toHaveBeenCalled();
    expect(f.task.status).toBe('in_progress');
    expect(f.releaseLease).not.toHaveBeenCalled();
    expect(f.releaseLock).not.toHaveBeenCalled();
  });

  it.each(['ssh_target', 'run_directory', 'runtime_root'])('新信封与控制记录 %s 漂移时不得发 SSH', async (field) => {
    const f = fixture();
    f.envelope.execution_location = { ...f.location, runtime_root: '~/.openclaw/commander' };
    f.control.execution_location = { ...f.envelope.execution_location, [field]: field === 'runtime_root'
      ? '~/.local/share/zenithjoy/phone-candidates/' + 'a'.repeat(40) + '/runtime/commander'
      : field === 'ssh_target' ? 'worker@different-host' : '~/wf-agent-runs/wfd-different' };
    await reconcileCommanderTask(f.pool, f.taskId, { target: 'changed-primary', sshProbe: f.sshProbe,
      releaseLease: f.releaseLease, releaseLock: f.releaseLock });
    expect(f.sshProbe).not.toHaveBeenCalled();
    expect(f.task.status).toBe('in_progress');
    expect(f.releaseLease).not.toHaveBeenCalled();
    expect(f.releaseLock).not.toHaveBeenCalled();
  });
});

it('信封有位置但控制记录缺失时不联系远端', async () => {
  const f = fixture();
  f.envelope.execution_location = { ...f.location, runtime_root:'~/.openclaw/commander' };
  delete f.control.execution_location;
  await reconcileCommanderTask(f.pool, f.taskId, { sshProbe: f.sshProbe });
  expect(f.sshProbe).not.toHaveBeenCalled();
});

it.each(['相同','控制记录不同','摘要不同','任务已结束','缺官方终态','已拒绝','篡改输出','篡改拒绝序号','恢复成功','篡改原事件'])('历史交付停止前核对原事件与锁内记录 %s', async mode => {
  const f = fixture();
  const { protocol, run_id, attempt, owner_epoch } = f.envelope;
  const { digest } = await import('../commander-v2-contract.js');
  const rejected = ['已拒绝','篡改输出','篡改拒绝序号','恢复成功','篡改原事件'].includes(mode);
  const frozen = { input: {}, input_sha256: digest({}), definition: {} };
  Object.assign(f.envelope, frozen, { contract: rejected ? {output_schema:{type:'object',required:['report']}} : {} });
  const delivery = {...frozen,protocol,run_id,attempt,owner_epoch,task_id:f.taskId,status:'completed',outputs:{},
    evidence:['source'], effects:[], cleanup:{completed:true,evidence:['cleanup']}};
  const event = {protocol,run_id,attempt,owner_epoch,seq:1,type:'delivery',data:delivery};
  await receiveCommanderEvent(f.pool, f.taskId, event);
  const saved = f.db.query.mock.calls.find(([sql]) => sql.includes("jsonb_build_object('workflow_control'"));
  Object.assign(f.control, JSON.parse(saved[1][1]));
  const sha256 = digest(event);
  if (rejected) expect(f.control.success_claim_rejected).toMatchObject({code:'output_contract_invalid',seq:1});
  if (mode === '控制记录不同') f.control.delivery.status = 'failed';
  if (mode === '篡改输出') f.control.delivery.outputs = {report:'fake'};
  if (mode === '篡改拒绝序号') f.control.success_claim_rejected.seq = 2;
  if (mode === '恢复成功') {
    f.control.delivery = delivery;
    delete f.control.success_claim_rejected;
  }
  if (mode === '篡改原事件') delivery.outputs = {forged:true};
  f.sshProbe.mockResolvedValue(JSON.stringify({envelope:f.envelope,delivery,events:[event],
    ...(mode === '缺官方终态' ? {} : archiveProof(f.envelope)),
    runtime:{phase:'awaiting_verify',execution_stopped:true}}));
  f.db.query.mockImplementation(async sql => {
    if (sql.startsWith('SELECT payload FROM task_events')) return {rows:[{payload:{...event,
      sha256:mode === '摘要不同' ? 'different' : sha256}}]};
    if (sql.startsWith('SELECT * FROM tasks')) {
      const row=structuredClone(f.task);
      if (sql.includes('FOR UPDATE') && mode === '任务已结束') row.status='completed';
      return {rows:[row]};
    }
    return {rows:[]};
  });
  const finishRun=vi.fn();
  await reconcileCommanderTask(f.pool,f.taskId,{sshProbe:f.sshProbe,finishRun,releaseLease:f.releaseLease,releaseLock:f.releaseLock});
  for (const fn of [finishRun,f.releaseLease,f.releaseLock]) expect(fn).toHaveBeenCalledTimes(
    ['相同','已拒绝'].includes(mode) ? 1 : 0);
  if (mode === '已拒绝') expect(finishRun.mock.calls[0][0]).toMatchObject({
    status:'failed',result:{delivery:{status:'failed',failure:{code:'output_contract_invalid'}}},
  });
  expect(f.db.query.mock.calls.some(([sql])=>/status\s*=\s*'completed'/.test(sql))).toBe(false);
});
