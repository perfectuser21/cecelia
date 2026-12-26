import { describe, it, expect } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { collectManagedMetrics } from '../lib/managed-run-metrics.js';
import { inspectCodingLaunch } from '../execution-directory/coding-worker.js';
import coding from '../../scripts/fleet-worker/coding-runner.cjs';
import http from '../../scripts/fleet-worker/coding-http.cjs';
import docker from '../../scripts/fleet-worker/script-docker.cjs';

const identity = { task_id:randomUUID(),run_id:randomUUID(),machine_id:'us-mac-m4',branch:'cp-meter',
  repo:'perfectuser21/cecelia',account_id:'team6',request_nonce:randomUUID() };

function fixture(duration) {
  const writes = [];
  const pool = { async query(sql,args) {
    if (sql.includes('FROM capacity_reservations')) return { rows:[{task_id:'script',owner_key:'script-a1',duration}] };
    if (sql.includes('FROM task_runs')) return { rows:[{ ...identity,
      launch:{...identity,schema_version:'fleet-coding-start/v1',status:'accepted'} }] };
    writes.push([sql,args]);
  } };
  return { pool,writes };
}

describe('受管执行计量', () => {
  const turn = [{input_tokens:17,output_tokens:0,cached_input_tokens:5}];
  it.each([
    ['两轮完整', [turn,turn], [24,0,10]],
    ['缺少一轮', [turn,null], [null,null,null]],
  ])('读取真实受管进程退出签名回执，重复观察不累加，%s', async (_,batches,expected) => {
    const root = mkdtempSync(join(tmpdir(),'meter-'));
    try {
      const launcher = join(root,'launch');
      const code = `#!${process.execPath}
require('node:fs').writeFileSync('usage.json',JSON.stringify(${JSON.stringify(batches)}))
setTimeout(()=>{},300)`;
      writeFileSync(launcher,code,{mode:0o500});
      const runner = coding.createCodingRunner({stateRoot:join(root,'state'),launcher,
        launcherSha256:createHash('sha256').update(code).digest('hex')});
      await runner.start(identity);
      for (let i=0; i<100 && runner.inspect(identity).status!=='exited'; i++) await delay(25);
      const token = randomUUID();
      const inspect = ({metrics}) => inspectCodingLaunch({
        endpoint:'http://localhost', identity, token, metrics,
        fetchFn:async (_,request) => {
          let response;
          await http.handleCodingRequest(request,{},{
            action:'inspect',runner,machineId:identity.machine_id,token,readJson:async()=>JSON.parse(request.body),
            writeJson:(_,status,body)=>{ response=Response.json(body,{status}); },
          });
          return response;
        },
      });
      expect(await inspect({metrics:false})).not.toHaveProperty('metrics');
      const {pool,writes} = fixture(null);
      await collectManagedMetrics(pool,inspect);
      await collectManagedMetrics(pool,inspect);
      expect(writes).toHaveLength(2);
      expect(writes[0]).toEqual(writes[1]);
      expect(writes[0][0]).toContain('ON CONFLICT (task_id,run_id)');
      const args = writes[0][1];
      expect(args.slice(0,2)).toEqual([identity.task_id,identity.run_id]);
      expect(args[2]).toBeGreaterThanOrEqual(300);
      expect(args[3]).toBeGreaterThan(0);
      expect(args.slice(4)).toEqual(expected);
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  it('容器采用 Docker 时间，内存配额与未绑定的 Codex 回执不入账', async () => {
    const id='a'.repeat(64);
    const adapter=docker.createScriptDockerAdapter({run:async()=>({stdout:JSON.stringify([{Id:id,
      HostConfig:{Memory:1000000},State:{Status:'exited',StartedAt:'2026-01-01T00:00:00Z',FinishedAt:'2026-01-01T00:00:01.120Z'}}])})});
    const {pool,writes}=fixture((await adapter.inspect(id)).execution_duration_ms);
    await collectManagedMetrics(pool,async()=>({...identity,run_id:randomUUID(),status:'exited',
      schema_version:'fleet-coding-inspect/v1',metrics:{input_tokens:33}}));
    expect(writes.map(row=>row[1])).toEqual([['script','script-a1',1120,null,null,null,null]]);
  });

  it('缺证、溢出、负数和订阅百分比都不写入', async () => {
    const {pool,writes}=fixture(-1);
    await collectManagedMetrics(pool,async()=>({...identity,status:'exited',
      schema_version:'fleet-coding-inspect/v1',metrics:{input_tokens:2**31,percent:33,output_tokens:'3'}}));
    expect(writes).toEqual([]);
  });
});
