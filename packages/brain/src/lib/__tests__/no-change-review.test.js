import { expect,it } from 'vitest';
import { verifyNoChangeGithub } from '../no-change-review.js';
const sha='a'.repeat(40),repo='perfectuser21/cecelia';
function reader({current=sha,conclusion='success',app=123,expectedApp=123,status='completed',ref='b'.repeat(40),pulls=[]}={}){
 return async path=>{
  if(path.endsWith('/branches/main'))return {commit:{sha:current}};
  if(path.endsWith('/required_status_checks'))return {contexts:['required'],checks:[{context:'required',app_id:expectedApp}]};
  if(path.includes('/check-runs?'))return {total_count:1,check_runs:[{name:'required',head_sha:sha,status,conclusion,app:{id:app},started_at:'2026-01-01'}]};
  if(path.includes('/status?'))return {statuses:[]};
  if(path.includes('/git/ref/heads/'))return ref===null?null:{object:{sha:ref}};
  if(path.includes('/pulls?'))return pulls;
  throw Error('unexpected');
 };
}
it('仅接受当前主线的相同提交、正确应用和成功的必需检查',async()=>{
 await expect(verifyNoChangeGithub(repo,sha,reader(),'cp-fixture','b'.repeat(40))).resolves.toBe(sha);
 for(const options of [{current:'b'.repeat(40)},{conclusion:'failure'},{app:456},{status:'in_progress'},{ref:'c'.repeat(40)},{pulls:[{number:1}]}])
  await expect(verifyNoChangeGithub(repo,sha,reader(options),'cp-fixture','b'.repeat(40))).rejects.toMatchObject({code:'NO_CHANGE_UNCONFIRMED'});
});
it('无配置内服凭据或本机匿名请求均不可调用无改动结单入口',async()=>{
 const express=(await import('express')).default, request=(await import('supertest')).default;
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const app=express().use(express.json(),createCodingMergeGateRouter({pool:{}}));
 const previous=process.env.CECELIA_INTERNAL_TOKEN;
 try{delete process.env.CECELIA_INTERNAL_TOKEN;
  expect((await request(app).post('/no-change/complete').send({})).status).toBe(401);
  process.env.CECELIA_INTERNAL_TOKEN='test-token';
  expect((await request(app).post('/no-change/complete').send({})).status).toBe(401);
  expect((await request(app).post('/no-change/complete').set('X-Internal-Token','wrong').send({})).status).toBe(401);
  expect((await request(app).post('/no-change/complete').set('X-Internal-Token','test-token').send({})).status).toBe(409);
 }finally{if(previous===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=previous;}
});
it.each(['example.com/other','../cecelia','perfectuser21/../other','perfectuser21/cecelia?redirect=bad'])('拒绝非授权仓库且不发请求 %s',async bad=>{
 let calls=0;
 await expect(verifyNoChangeGithub(bad,sha,async()=>{calls++;},'cp-fixture','b'.repeat(40)))
  .rejects.toMatchObject({code:'NO_CHANGE_UNCONFIRMED'});
 expect(calls).toBe(0);
});
