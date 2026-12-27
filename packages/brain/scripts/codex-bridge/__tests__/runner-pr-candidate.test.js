import {test,expect} from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawn} from 'node:child_process'; import http from 'node:http'; import {fileURLToPath} from 'node:url';
const usage=fileURLToPath(new URL('../managed-usage.sh',import.meta.url));
const id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',run='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',head='b'.repeat(40),base='a'.repeat(40),epoch='2026-12-27 12:34:56.123456+00';
const trusted={task_id:id,run_id:run,claimed_by:'worker',claim_epoch:epoch,repo:'org/repo',branch:'cp-test',pr_number:42,pr_url:'https://github.com/org/repo/pull/42',head_sha:'c'.repeat(40),base_sha:base};
async function check(mutate=()=>{}) {
 const candidate={task_id:id,actor:'worker',current_run_id:run,repo:'org/repo',pr_number:42,pr_url:trusted.pr_url,head_sha:head};
 const task={id,status:'in_progress',claimed_by:'worker',claimed_at:'2026-12-27T12:34:56.123Z',payload:{current_run_id:run,branch:'cp-test',base_repo:'org/repo',base_sha:base},result:{ship_candidate:candidate}};
 const proof={schema_version:'managed-workspace-resume-candidate/v1',verdict:'pass',task_id:id,run_id:run,claimed_by:'worker',claim_epoch:epoch,repo:'org/repo',branch:'cp-test',pr_number:42,pr_url:trusted.pr_url,head_sha:head,main_sha:'d'.repeat(40)};
 const c={task,proof,status:200,drift:false};mutate(c);let reads=0;
 const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url===`/api/brain/tasks/${id}/managed-pr-candidate?run_id=${run}`){res.statusCode=c.status;if(c.delay)return setTimeout(()=>res.end(JSON.stringify(proof)),c.delay);return res.end(JSON.stringify(proof));}if(req.url===`/api/brain/tasks/${id}`){reads++;return res.end(JSON.stringify(c.drift&&reads===2?{...task,claimed_by:'other'}:task));}res.writeHead(404);res.end();});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const temp=c.shortTimeout?fs.mkdtempSync(path.join(os.tmpdir(),'candidate-')):null;const selected=temp?path.join(temp,'usage.sh'):usage;if(temp)fs.writeFileSync(selected,fs.readFileSync(usage,'utf8').replace('`,120000);','`,100);'));
 const env={...process.env,BRAIN_API_URL:`http://127.0.0.1:${server.address().port}`,TASK_ID:id,BOUND_RUN:run,BOUND_OWNER:'worker',BRANCH:'cp-test',TASK_SNAPSHOT:JSON.stringify(task),MANAGED_RESUME_PR:JSON.stringify(trusted),USAGE:selected};
 const child=spawn('/bin/bash',['-c','source "$USAGE" --verify-pr-update org/repo 42 "$1"','fixture',head],{env});let output='';child.stderr.on('data',v=>output+=v);const code=await new Promise(r=>child.on('close',r));server.close();if(temp)fs.rmSync(temp,{recursive:true,force:true});return {code,output,reads};
}
test('当前主线和新候选有受保护证明时接受',async()=>{const r=await check();expect(r.code,r.output).toBe(0);expect(r.reads).toBe(2);});
test.each([['运行',c=>{c.proof.run_id='wrong';}],['领取微秒',c=>{c.proof.claim_epoch='2026-12-27 12:34:56.123000+00';}],['其他 PR',c=>{c.proof.pr_number=43;}],['提交',c=>{c.proof.head_sha='e'.repeat(40);}],['主线',c=>{c.proof.main_sha='invalid';}],['拒绝裁定',c=>{c.proof.verdict='blocked';}],['未登记候选',c=>{c.status=409;}],['读回漂移',c=>{c.drift=true;}],['暂停',c=>{c.task.payload.stop_requested=true;}],['候选领取者',c=>{c.task.result.ship_candidate.actor='other';}]])('拒绝%s不符',async(_name,mutate)=>{const r=await check(mutate);expect(r.code,r.output).not.toBe(0);});

test('候选证明读取慢于十秒仍可完成',async()=>{const r=await check(c=>{c.delay=10200;});expect(r.code,r.output).toBe(0);},20000);
test('候选证明超过预算时拒绝',async()=>{const r=await check(c=>{c.delay=500;c.shortTimeout=true;});expect(r.code,r.output).not.toBe(0);});
