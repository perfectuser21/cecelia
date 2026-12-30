import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { verifyHistoricalGithub } from '../historical-github.js';

const name = 'perfectuser21/cecelia', repo = { full_name: name };
const [base, original, main, head, merge, tree] = [...'abcdef'].map(ch => ch.repeat(40));
const paths = Array.from({length:7}, (_,i) => `src/f${i}.js`);
const branch = 'cp-12345678-review';
const input = { pr_number:1, branch, base_sha:base, original_sha:original,
  paths, comment_id:2, ci_run_id:3, deploy_run_id:4 };
const prUrl = `https://github.com/${name}/pull/1`;
const timestamp = minute => `2026-12-01T00:0${minute}:00Z`;
const blob = text => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
const patch = '@@ -1,2 +1,2 @@\n context\n-before\n+after';
const prior = 'context\nbefore\n', result = 'context\nafter\n';
const diff = paths.map(path => `diff --git a/${path} b/${path}
index ${blob(prior).slice(0,10)}..${blob(result).slice(0,10)} 100644
--- a/${path}
+++ b/${path}
${patch}
`).join('');
const patchId = execFileSync('git',['patch-id','--stable'],{input:diff,encoding:'utf8'}).split(' ')[0];
const attempt = 2;
const jobNames = ['security','runtime-integration','CodeQL (python)','CodeQL (actions)',
  'CodeQL (javascript-typescript)','Check (scripts )','Check (ops )','Check (image )','Check (brain-integration )',
  ...Array.from({length:6},(_,i)=>`Check (brain-unit ${i+1})`),'源码保底通过','Brain发布与版本确认','Foundation正式发布验证'];

function fixture() {
  const pr = {number:1,state:'closed',merged:true,changed_files:7,merged_at:timestamp(5),merge_commit_sha:merge,
    head:{ref:branch,sha:head,repo},base:{ref:'main',sha:main,repo},html_url:prUrl};
  const comment = {id:2,author_association:'OWNER',user:{login:'perfectuser21'},issue_url:`https://api.github.com/repos/${name}/issues/1`,
    html_url:prUrl+'#issuecomment-2',created_at:timestamp(2),updated_at:timestamp(2),
    body:'**PASS · 独立 Codex 验收**\n- 基线 `'+main+'`，候选 `'+head+'`。对照原候选 `'+original+'`，两版补丁的 `git patch-id --stable` 均为 `'+patchId+'`。'};
  const commit = (sha,...parents) => ({sha,committer:{date:timestamp(1)},tree:{sha:tree},parents:parents.map(sha=>({sha}))});
  const compare = (a,b) => ({status:'ahead',base_commit:{sha:a},merge_base_commit:{sha:a},commits:[{sha:b}],total_commits:1,
    files:paths.map(filename=>({filename,sha:blob(result),status:'modified',patch,additions:1,deletions:1}))});
  const old = compare(base,original), fresh = compare(main,head);
  const data = {'pulls/1':pr,'issues/comments/2':comment,
    ['git/commits/'+head]:commit(head,original,main),['git/commits/'+merge]:commit(merge,main),
    [`compare/${base}...${original}`]:old,[`compare/${main}...${head}`]:fresh,
    [`compare/${merge}...main`]:compare(merge,'0'.repeat(40)),
    [`compare/${base}...${main}`]:compare(base,main)};
  for (const id of [3,4]) {
    const ci = id===3, head_sha=ci?head:merge;
    data['actions/runs/'+id] = {id,repository:repo,head_repository:repo,workflow_id:12,path:'.github/workflows/ci.yml',
      name:'CI · refs/'+(ci?'pull/1/merge':'heads/main'),event:ci?'pull_request':'push',head_branch:ci?branch:'main',
      head_sha,run_attempt:attempt,status:'completed',conclusion:'success',created_at:timestamp(ci?1:6),updated_at:timestamp(ci?4:9)};
    const jobs = jobNames.map((name,i)=>({name,id:id*100+i,run_id:id,head_sha,run_attempt:attempt,status:'completed',
      conclusion:i===17 || (ci && i===16)?'skipped':'success'}));
    data[`actions/runs/${id}/jobs?per_page=100`] = {total_count:jobs.length,jobs};
  }
  data['actions/jobs/416/logs'] = `${timestamp(8)} Director 已核对运行版本 ${merge}，主线目标 ${merge}，Brain ${merge}\n`;
  for (const path of paths) data[`contents/${path}?ref=${main}`] = {type:'file',path,sha:blob(prior),encoding:'base64',content:Buffer.from(prior).toString('base64')};
  const gh = async (path,format) => {
    if(format==='diff') return data[path].diff ?? diff;
    if(!Object.hasOwn(data,path)) throw Error('unexpected path '+path);
    return data[path];
  };
  return {data,pr,comment,old,fresh,gh};
}

it('核实同仓双亲候选、七文件精确重放、原独验与重跑发布，稳定读回', async()=>{
  const {gh} = fixture();
  const proof = await verifyHistoricalGithub(input,gh);
  expect(proof).toMatchObject({...input,main_sha:main,head_sha:head,merge_sha:merge,tree_sha:tree,
    pr_url:prUrl,merged_at:timestamp(5),patch_id:patchId,deploy_job_id:416,deploy_attempt:2});
  expect(await verifyHistoricalGithub(input,gh)).toEqual(JSON.parse(JSON.stringify(proof)));
});

it.each([
  ['跨仓',({pr})=>{pr.head.repo={full_name:'other/repo'};}],
  ['错误主线',({data})=>{data[`compare/${merge}...main`].merge_base_commit.sha=base;}],
  ['父顺序',({data})=>data['git/commits/'+head].parents.reverse()],
  ['发布树',({data})=>{data['git/commits/'+merge].tree.sha=base;}],
  ['共同基点',({old})=>{old.merge_base_commit.sha=main;}],
  ['额外文件',({fresh})=>fresh.files.push(fresh.files[0])],
  ['重命名',({old})=>{old.files[0].status='renamed';}],
  ['空白被改',({fresh})=>{fresh.files[0].patch+=' ';}],
  ['同补丁标识下的上下文空白漂移',({fresh})=>{fresh.diff=diff.replace(' context','  context');}],
  ['同补丁标识下的增行空白漂移',({fresh})=>{
    fresh.files[0].patch=patch+' ';
    fresh.diff=diff.replace('+after','+after ');
  }],
  ['新候选完整文件与重放不符',({fresh})=>{
    const different=blob(result+'unexpected');
    fresh.diff=diff.replace(blob(result).slice(0,10),different.slice(0,10));
    fresh.files[0].sha=different;
  }],
  ['新基线原件被替换',({data})=>{data[`contents/${paths[0]}?ref=${main}`].content='YQ==';}],
  ['新候选内容不符',({fresh})=>{fresh.files[0].sha=base;}],
  ['原评论编辑',({comment})=>{comment.updated_at=timestamp(3);}],
  ['异单评论',({comment})=>{comment.issue_url+='2';}],
  ['伪造作者',({comment})=>{comment.user.login='other';}],
  ['替换原候选',({comment})=>{comment.body=comment.body.replace(original,base);}],
  ['无通过结论',({comment})=>{comment.body=comment.body.replace('PASS','FAIL');}],
  ['错误事件',({data})=>{data['actions/runs/3'].event='push';}],
  ['错误发布工作流',({data})=>{data['actions/runs/4'].path='other';}],
  ['旧发布作业',({data})=>{data['actions/runs/4/jobs?per_page=100'].jobs[16].run_attempt=1;}],
  ['缺 CI',({data})=>{data['actions/runs/3/jobs?per_page=100'].jobs[2].conclusion='skipped';}],
  ['日志结算异版',({data})=>{data['actions/jobs/416/logs']=data['actions/jobs/416/logs'].replace(merge,head);}],
])('拒绝%s',async(_,change)=>{
  const f=fixture(); change(f);
  await expect(verifyHistoricalGithub(input,f.gh)).rejects.toThrow('HISTORICAL_GITHUB_UNCONFIRMED');
});

it('输入越界时在发出 GitHub 请求前拒绝', async()=>{
  let calls=0;
  const gh=async()=>{calls++;};
  for(const override of [{pr_number:'1'},{base_sha:'../main'},{paths:[...paths.slice(1),'../a']},
    {branch:'main'},{ci_run_id:-1},{deploy_run_id:3},{paths:paths.slice(1)}]) {
    await expect(verifyHistoricalGithub({...input,...override},gh)).rejects.toThrow('HISTORICAL_GITHUB_UNCONFIRMED');
  }
  expect(calls).toBe(0);
});
