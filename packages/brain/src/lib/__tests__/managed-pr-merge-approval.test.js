import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {mergeManagedPr} from '../managed-pr-merge.js';
const task_id='11111111-1111-4111-8111-111111111111',run_id='22222222-2222-4222-8222-222222222222',authority_id='33333333-3333-4333-8333-333333333333';
const intent={schema_version:'managed-pr-merge-intent/v1',task_id,run_id,claimed_by:'worker',claim_epoch:'2026-12-28T00:00:00.123456Z',
 repo:'perfectuser21/cecelia',branch:'cp-test',pr_number:42,pr_url:'https://github.com/perfectuser21/cecelia/pull/42',
 head_sha:'a'.repeat(40),main_sha:'b'.repeat(40),candidate_sha256:'c'.repeat(64)};
const independent_review={task_id,run_id,repo:intent.repo,pr_number:42,head_sha:intent.head_sha,base_sha:intent.main_sha,
 thread_id:'44444444-4444-4444-8444-444444444444',parent_thread_id:'55555555-5555-4555-8555-555555555555',depth:1,
 agent_path:'/root/independent_verification',model:'gpt-6.1-terra',effort:'medium',turn_context_sha256:'d'.repeat(64),report_sha256:'e'.repeat(64),
 verifier:'independent-qa',verdict:'PASS',cwd_verified:true,operator_verified:true};
const inputFor=text=>({task_id,run_id,claimer:'worker',claim_epoch:intent.claim_epoch,authority_id,authority_claimer:'reviewer',authority_epoch:'2026-12-28T00:00:01Z',
 report:JSON.stringify({schema_version:'managed-pr-merge-approval/v1',verdict:'APPROVED',approved_by:'reviewer',independent_review,intent_json:text,
  intent_sha256:createHash('sha256').update(text).digest('hex')})});
it('只接受宿主真实 JSON.stringify 固定顺序和单换行的原字节',async()=>{
 const connect=vi.fn(async()=>{throw Error('fixture_connection');}),pool={connect};
 await expect(mergeManagedPr({pool,input:inputFor(JSON.stringify(intent)+'\n')})).rejects.toThrow('fixture_connection');expect(connect).toHaveBeenCalledOnce();
 for(const text of [JSON.stringify(intent),JSON.stringify(intent)+'\n ',JSON.stringify({task_id,...intent})+'\n',
  JSON.stringify(intent).replace('"pr_number":42','"pr_number":42,"pr_number":42')+'\n']) {
  connect.mockClear();await expect(mergeManagedPr({pool,input:inputFor(text)})).rejects.toThrow();expect(connect).not.toHaveBeenCalled();
 }
});

it('合并拒绝日志只记录固定阶段和整数耗时',async()=>{
 const log=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try {
  const pool={connect:async()=>{throw Error('credential_in_error');}};
  await expect(mergeManagedPr({pool,input:inputFor('private_report')})).rejects.toThrow();
  await expect(mergeManagedPr({pool,input:inputFor(JSON.stringify(intent)+'\n')})).rejects.toThrow();
  expect(log.mock.calls).toEqual(['approval','connection'].map(stage=>['[managed-pr-merge]',{stage,elapsed_ms:expect.any(Number)}]));
  expect(log.mock.calls.every(([,entry])=>Number.isSafeInteger(entry.elapsed_ms)&&entry.elapsed_ms>=0)).toBe(true);
 } finally {log.mockRestore();}
});
