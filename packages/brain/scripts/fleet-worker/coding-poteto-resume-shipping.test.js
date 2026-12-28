import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {it,expect} from 'vitest';
import {withLegacyRunnerIntent} from './coding-poteto-resume-intent.fixture.js';

it('旧启动器在隔离门禁替身中保留真实意图和候选',async()=>{
 await withLegacyRunnerIntent(async ({bytes,intent,intentSha256,job,head,main,runRoot})=>{
  const files=fs.readdirSync(runRoot).filter(x=>x.startsWith('.managed-pr-intent-'));expect(files).toHaveLength(1);
  expect(fs.statSync(`${runRoot}/${files[0]}`).mode&0o777).toBe(0o600);expect(createHash('sha256').update(bytes).digest('hex')).toBe(intentSha256);
  expect(intent).toMatchObject({task_id:job.task_id,run_id:job.run_id,head_sha:head,main_sha:main});expect(intent).not.toHaveProperty('verdict');
 });
},30000);

it('真实旧启动器意图原文进入内服正式入口，篡改与重复键在数据库前拒绝',async()=>{
 const [{default:express},{default:supertest},{createCodingMergeGateRouter},{randomUUID}]=await Promise.all([import('express'),import('supertest'),import('../../src/routes/coding-merge-gate.js'),import('node:crypto')]);
 await withLegacyRunnerIntent(async ({bytes,intent,intentSha256,job,claimEpoch})=>{
  let connections=0;const pool={connect:async()=>{connections++;throw Error('isolated_database_sentinel');}};
  const app=express();app.use(express.json());app.use(createCodingMergeGateRouter({pool}));const prior=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='isolated-fixture-token';
  const independent_review={thread_id:randomUUID(),parent_thread_id:randomUUID(),depth:1,agent_path:'/root/reviewer',model:'gpt-6.1-terra',effort:'medium',turn_context_sha256:'1'.repeat(64),report_sha256:'2'.repeat(64),verifier:'independent-reviewer',head_sha:intent.head_sha,base_sha:intent.main_sha,task_id:job.task_id,run_id:job.run_id,repo:intent.repo,pr_number:intent.pr_number,verdict:'PASS',cwd_verified:true,operator_verified:true};
  const report=raw=>JSON.stringify({schema_version:'managed-pr-merge-approval/v1',verdict:'APPROVED',approved_by:'independent-reviewer',intent_json:raw,intent_sha256:createHash('sha256').update(raw).digest('hex'),independent_review});
  const raw=bytes.toString('utf8'),input={task_id:job.task_id,run_id:job.run_id,claimer:intent.claimed_by,claim_epoch:claimEpoch,authority_id:randomUUID(),authority_claimer:'independent-reviewer',authority_epoch:claimEpoch,report:report(raw)};
  try{
   expect(createHash('sha256').update(raw).digest('hex')).toBe(intentSha256);
   await supertest(app).post('/managed-pr-merge').send(input).expect(401);expect(connections).toBe(0);
   await supertest(app).post('/managed-pr-merge').set('x-internal-token','isolated-fixture-token').send(input).expect(409);expect(connections).toBe(1);
   const altered={...input,report:JSON.stringify({...JSON.parse(input.report),intent_json:raw.replace(intent.head_sha,'f'.repeat(40))})};
   await supertest(app).post('/managed-pr-merge').set('x-internal-token','isolated-fixture-token').send(altered).expect(409);expect(connections).toBe(1);
   expect(raw.startsWith('{')).toBe(true);const duplicate='{"schema_version":"other",'+raw.slice(1);
   await supertest(app).post('/managed-pr-merge').set('x-internal-token','isolated-fixture-token').send({...input,report:report(duplicate)}).expect(409);expect(connections).toBe(1);
  }finally{if(prior===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=prior;}
 });
},30000);

test('旧 launcher 经许可录证后由同一 run 下一轮生成新候选意图',async()=>{
 await withLegacyRunnerIntent(async ({intent,getHostResult})=>{const candidate=getHostResult().candidate;expect(candidate.evidence.at(-1).command).toBe('native subagent review');expect(Object.keys(candidate.dod_evidence).length).toBeGreaterThan(0);const sort=x=>Array.isArray(x)?x.map(sort):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;expect(intent.candidate_sha256).toBe(createHash('sha256').update(JSON.stringify(sort(candidate))).digest('hex'));},{review:true});
},30000);
