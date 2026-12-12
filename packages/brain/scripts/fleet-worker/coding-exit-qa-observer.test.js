import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { observeCodingExitQa, seedCodingExitQa } from './coding-exit-qa-observer.mjs';

const token=randomBytes(32).toString('hex');
const cases=['positive','running','bad_signature','wrong_run'].map(scenario => ({
  scenario,task_id:randomUUID(),run_id:randomUUID(),repo:'perfectuser21/zenithjoy-toonflow',
  branch:'cp-qa-fixture',machine_id:'us-mac-m4',account_id:'team6',
}));
function envelope(row, preflight=false) {
  const {scenario,...identity}=row, request={...identity,request_nonce:randomUUID()};
  const isRunning=scenario==='running'&&!preflight;
  const receipt={schema_version:'fleet-coding-inspect/v1',...request,status:isRunning?'running':'exited',
    ...(isRunning?{}:{exit_code:1,signal:null})};
  if (scenario==='wrong_run'&&!preflight) receipt.run_id=randomUUID();
  let signature=createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex');
  if (scenario==='bad_signature'&&!preflight) signature='0'.repeat(64);
  return {request,envelope:{receipt,signature}};
}
function fixture({ baseline=false }={}) {
  const positive=cases.find(x=>x.scenario==='positive'), preflight=envelope(positive,true);
  const audit={cases:Object.fromEntries(cases.map(row=>{
    const item=baseline?null:envelope(row);
    return [row.run_id,{inspect_count:baseline?0:1,launch_count:0,
      receipt_sha256:item?createHash('sha256').update(JSON.stringify(item.envelope)).digest('hex'):null,
      request:item?.request??null,envelope:item?.envelope??null}];
  })),preflight,start_count:0};
  const rows=cases.map(row=>({task_id:row.task_id,run_id:row.run_id,task_status:!baseline&&row.scenario==='positive'?'failed':'in_progress',
    run_status:!baseline&&row.scenario==='positive'?'failed':'running',ended_at:!baseline&&row.scenario==='positive'?'now':null,
    exit_code:!baseline&&row.scenario==='positive'?1:null,event_count:!baseline&&row.scenario==='positive'?1:0,
    current_run_id:row.run_id,claimed_by:!baseline&&row.scenario==='positive'?null:'isolated-qa',
    claimed_at:!baseline&&row.scenario==='positive'?null:'2026-01-01T00:00:00.000Z',
    task_record:!baseline&&row.scenario==='positive'?{
      task_id:row.task_id,run_id:row.run_id,repo:row.repo,branch:row.branch,machine_id:row.machine_id,account_id:row.account_id,
      claimed_by:'isolated-qa',claimed_at:'2026-01-01T00:00:00.000Z',exit_code:1,signal:null,retry_safe:false,
      observed_at:'2026-12-11T00:00:00.000Z'}:null,
    run_record:null,run_exit_code:!baseline&&row.scenario==='positive'?1:null,events:[],
    branch:row.branch,repo:row.repo,launch:{schema_version:'fleet-coding-start/v1',status:'accepted',
      task_id:row.task_id,run_id:row.run_id,repo:row.repo,branch:row.branch,machine_id:row.machine_id,account_id:row.account_id}}));
  for(const row of rows) if(row.task_record) { row.run_record=structuredClone(row.task_record);row.events=[structuredClone(row.task_record)]; }
  const query=vi.fn(async sql => /FROM working_memory/i.test(sql)
    ? {rows:baseline?[]:[{value_json:{ok:true}}]} : /SELECT/i.test(sql)?{rows}:{rows:[]});
  return { audit, rows, client:{query} };
}

describe('隔离 PG 独立观察者', () => {
  it.each([false,true])('只读观察并独立核验 HMAC 和全字段，基线=%s',async baseline=>{
    const f=fixture({baseline});
    const result=await observeCodingExitQa({client:f.client,cases,token,audit:f.audit,revision:'a'.repeat(40)});
    expect(result.status).toBe('observed');
    expect(result.job_available).toBe(!baseline);
    expect(result.worker).toMatchObject({status:'exited',exit_code:1,receipt_sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(result.cases.positive).toMatchObject({task_status:baseline?'in_progress':'failed',inspect_count:baseline?0:1,launch_count:0});
    expect(f.client.query.mock.calls[0][0]).toMatch(/READ ONLY/i);
    expect(f.client.query.mock.calls.every(([sql])=>!/^\s*(INSERT|UPDATE|DELETE|CREATE|DROP)/i.test(sql))).toBe(true);
  });
  it('拒绝伪造正例签名及错误字段',async()=>{
    const f=fixture();
    f.audit.cases[cases[0].run_id].envelope.signature='0'.repeat(64);
    await expect(observeCodingExitQa({client:f.client,cases,token,audit:f.audit,revision:'a'.repeat(40)})).rejects.toThrow();
  });
  it('缺行或错绑运行时拒绝输出',async()=>{
    const f=fixture(); f.rows[0].launch.run_id=randomUUID();
    await expect(observeCodingExitQa({client:f.client,cases,token,audit:f.audit,revision:'a'.repeat(40)})).rejects.toThrow();
  });
  it('拒绝调度哨兵失败、重复 nonce 以及记录摘要不符',async()=>{
    const f=fixture();
    const query=f.client.query;
    f.client.query=vi.fn(async (...args)=>/FROM working_memory/i.test(args[0])
      ? {rows:[{value_json:{ok:false}}]} : query(...args));
    await expect(observeCodingExitQa({client:f.client,cases,token,audit:f.audit,revision:'a'.repeat(40)})).rejects.toThrow();
    const g=fixture();
    const first=g.audit.cases[cases[0].run_id], second=g.audit.cases[cases[1].run_id];
    second.request.request_nonce=first.request.request_nonce;
    second.envelope.receipt.request_nonce=first.request.request_nonce;
    second.envelope.signature=createHmac('sha256',token).update(JSON.stringify(second.envelope.receipt)).digest('hex');
    second.receipt_sha256=createHash('sha256').update(JSON.stringify(second.envelope)).digest('hex');
    await expect(observeCodingExitQa({client:g.client,cases,token,audit:g.audit,revision:'a'.repeat(40)})).rejects.toThrow();
    const h=fixture(); h.audit.cases[cases[0].run_id].receipt_sha256='0'.repeat(64);
    await expect(observeCodingExitQa({client:h.client,cases,token,audit:h.audit,revision:'a'.repeat(40)})).rejects.toThrow();
  });
  it('拒绝 payload 与原收口证据错绑、缺证、重派或反例出现收口证据',async()=>{
    const mutations=[
      f=>{f.rows[0].current_run_id=randomUUID();},
      f=>{f.rows[0].task_record=null;},
      f=>{f.rows[0].task_record.claimed_by='other';},
      f=>{f.rows[0].task_record.claimed_at='2026-01-02T00:00:00.000Z';},
      f=>{f.rows[0].task_record.retry_safe=true;},
      f=>{f.rows[0].task_record.repo='wrong';},
      f=>{f.rows[0].run_record.run_id=randomUUID();},
      f=>{f.rows[0].events[0].account_id='team1';},
      f=>{f.rows[1].task_record={task_id:cases[1].task_id};},
      f=>{f.audit.start_count=1;},
    ];
    for(const mutate of mutations) {
      const f=fixture();mutate(f);
      await expect(observeCodingExitQa({client:f.client,cases,token,audit:f.audit,revision:'a'.repeat(40)})).rejects.toThrow();
    }
  });
  it('种入的任务标题不暴露测试场景',async()=>{
    const query=vi.fn(async sql=>/SELECT 1 FROM execution_nodes/.test(sql)?{rows:[]}:{rows:[]});
    await seedCodingExitQa({query},cases);
    const inserted=query.mock.calls.filter(([sql])=>/INSERT INTO tasks\(/.test(sql));
    expect(inserted).toHaveLength(4);
    expect(new Set(inserted.map(([,args])=>args[1])).size).toBe(4);
    for (const [,args] of inserted) expect(args[1]).toBe('isolated coding exit fixture '+args[0]);
    expect(inserted.every(([,args])=>!cases.some(item=>String(args[1]).includes(item.scenario)))).toBe(true);
  });
});
