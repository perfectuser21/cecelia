import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statusCommander } from '../commander-v2-dispatch.js';

const homes = [];
afterEach(() => { while (homes.length) rmSync(homes.pop(), {recursive:true, force:true}); });

function sample() {
  const home = mkdtempSync(join(tmpdir(), 'archive-status-'));
  homes.push(home);
  const identity = { protocol:'commander-v2', run_id:'wfd-abcd', owner_epoch:2, attempt:1 };
  const envelope = { ...identity, task_id:'task', definition:{runtime_snapshot_sha256:'a'.repeat(64)} };
  const location = { ssh_target:'fixed-host', run_directory:'~/wf-agent-runs/wfd-abcd' };
  const dir = join(home,'wf-agent-runs',identity.run_id);
  mkdirSync(dir,{recursive:true});
  const delivery = { status:'completed', evidence:['original'] };
  const events = [{...identity,seq:1,type:'started',data:{}},{...identity,seq:2,type:'delivery',data:delivery}];
  const put = (name, value) => writeFileSync(join(dir,name+'.json'),JSON.stringify(value));
  put('envelope',envelope);
  put('runtime',{phase:'awaiting_verify', execution_stopped:true});
  put('delivery',delivery);
  put('events',events);
  const sshProbe = vi.fn(args => {
    expect(args.at(-2)).toBe('fixed-host');
    expect(args.at(-1)).not.toMatch(/openclaw|wf-status|wf-v2/);
    return execFileSync('/bin/sh',['-c',args.at(-1)],{env:{HOME:home,PATH:process.env.PATH},encoding:'utf8',stdio:'pipe'});
  });
  const read = () => statusCommander(envelope,{sshProbe},location);
  return {home,dir,envelope,events,put,read};
}

it('没有安装 Commander 时只读冻结目录，以一致的交付和运行状态确认停止', async()=>{
  const f=sample();
  expect(await f.read()).toMatchObject({run_id:'wfd-abcd',events:f.events,execution_stopped:true});
  expect(readdirSync(f.dir).sort()).toEqual(['delivery.json','envelope.json','events.json','runtime.json']);
  f.put('runtime',{phase:'executing',execution_stopped:false});
  expect(await f.read()).toMatchObject({execution_stopped:false});
});
it.each([
  ['信封漂移', f=>f.put('envelope',{...f.envelope,task_id:'other'})],
  ['任务代次冲突', f=>f.put('events',[{...f.events[0],owner_epoch:3},f.events[1]])],
  ['事件乱序', f=>f.put('events',[...f.events].reverse())],
  ['交付冲突', f=>f.put('delivery',{status:'failed'})],
  ['缺失交付', f=>rmSync(join(f.dir,'delivery.json'))],
  ['软链接', f=>{rmSync(join(f.dir,'events.json'));f.put('other',f.events);symlinkSync('other.json',join(f.dir,'events.json'));}],
])('拒绝不可信运行记录 %s',async(_,change)=>{
  const f=sample();change(f);
  await expect(f.read()).rejects.toThrow();
});
