import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const repo = 'perfectuser21/cecelia';
const run = promisify(execFile);
const limits = { timeout: 15000, maxBuffer: 12 * 1024 * 1024 };
const sha = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const id = n => Number.isSafeInteger(n) && n > 0;
const digest = text => createHash('sha256').update(text).digest('hex');
const blob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
function check(ok) {
  if (!ok) throw Error('HISTORICAL_GITHUB_UNCONFIRMED');
}
function time(value) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) && Number.isFinite(Date.parse(value)));
  return Date.parse(value);
}

async function github(path, format) {
  const args = ['api','--hostname','github.com','--method','GET'];
  if (format === 'diff') args.push('-H','Accept: application/vnd.github.diff');
  const { stdout } = await run('gh',[...args,`repos/${repo}/${path}`],{...limits,encoding:'buffer'});
  const text = new TextDecoder('utf-8',{fatal:true}).decode(stdout);
  return format ? text : JSON.parse(text);
}

function validate(input) {
  const {pr_number, branch, base_sha, original_sha, paths, comment_id, ci_run_id, deploy_run_id} = input;
  check([pr_number,comment_id,ci_run_id,deploy_run_id].every(id) && ci_run_id !== deploy_run_id);
  check(sha(base_sha) && sha(original_sha) && typeof branch === 'string' && /^(?:cp-|feature\/)[a-zA-Z0-9_-]+$/.test(branch));
  check(Array.isArray(paths) && paths.length === 7 && new Set(paths).size === 7);
  for (const path of paths) {
    check(typeof path === 'string' && path.length <= 256 &&
      path.split('/').every(part => /^[a-z0-9_-][a-z0-9._-]*$/i.test(part)));
  }
}

async function ancestry(gh, a, b) {
  const c = await gh(`compare/${a}...${b}`);
  check(c.base_commit.sha === a && c.merge_base_commit.sha === a &&
    (c.status === 'ahead' || (b === 'main' && c.status === 'identical')));
  return c;
}

async function compare(gh, a, b, paths) {
  const c = await ancestry(gh,a,b);
  check(c.total_commits === c.commits.length && c.commits.at(-1).sha === b && c.files.length === paths.length);
  const raw = await gh(`compare/${a}...${b}`,'diff');
  const sections = raw.split(/^diff --git /m);
  check(sections.shift() === '' && sections.length === paths.length);
  const files = new Map();
  for (const [i,file] of c.files.entries()) {
    const {filename:path,status,sha:oid,additions,deletions} = file;
    check(paths.includes(path) && !files.has(path) && status === 'modified' && !file.previous_filename && sha(oid));
    // GitHub 的 JSON 和 diff 可能以不同的上下文行数划分同一组 hunk。
    const patch = sections[i].split('\n').slice(4,-1).join('\n');
    const changes = value => value.split('\n').filter(line=>/^[+-]/.test(line)).join('\n');
    check(patch.startsWith('@@ ') && !patch.includes('\0') && changes(patch) === changes(file.patch));
    const lines = patch.split('\n');
    check(lines.every(line => /^(?:[ +-]|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/.test(line)));
    check(lines.filter(line=>line.startsWith('+')).length === additions &&
      lines.filter(line=>line.startsWith('-')).length === deletions && additions+deletions > 0);
    const index = sections[i].split('\n',2)[1];
    const match = /^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40}) (100644|100755)$/.exec(index);
    check(match && oid.startsWith(match[2]) && sections[i] ===
      `a/${path} b/${path}\n${index}\n--- a/${path}\n+++ b/${path}\n${patch}\n`);
    files.set(path,{oid,patch,mode:match[3],before:match[1]});
  }
  return {raw,files};
}

function git(cwd,args,input) {
  return new Promise((resolve,reject) => {
    const child = execFile('git',args,{...limits,cwd,env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',
      GIT_CONFIG_GLOBAL:'/dev/null',GIT_CEILING_DIRECTORIES:tmpdir()}},(error,out)=>error?reject(error):resolve(out));
    child.stdin.on('error',reject);
    child.stdin.end(input);
  });
}

async function replay(gh, previous, current, main, paths) {
  const dir = await mkdtemp(join(tmpdir(),'historical-github-'));
  try {
    const patchIds = [];
    for (const {raw} of [previous,current]) {
      const out = await git(dir,['patch-id','--stable'],raw);
      check(/^[a-f0-9]{40} 0{40}\n$/.test(out));
      patchIds.push(out.slice(0,40));
    }
    check(patchIds[0] === patchIds[1]);
    let edits = '';
    const normalize = patch => patch.replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/gm,'@@ -$1 +$2 @@');
    const files = [];
    for (const [i,path] of paths.entries()) {
      const from = previous.files.get(path), to = current.files.get(path);
      check(from.mode === to.mode && normalize(from.patch) === normalize(to.patch));
      const source = await gh(`contents/${path}?ref=${main}`);
      check(source.type === 'file' && source.path === path && source.encoding === 'base64' && sha(source.sha));
      const bytes = Buffer.from(source.content,'base64');
      check(blob(bytes) === source.sha && source.sha.startsWith(to.before));
      // 隔离目录只写顺序编号，不将远端路径用作本地路径。
      await writeFile(join(dir,String(i)),bytes,{flag:'wx'});
      edits += `diff --git a/${i} b/${i}\n--- a/${i}\n+++ b/${i}\n${from.patch}\n`;
      files.push({path,base_blob:source.sha,original_blob:from.oid,head_blob:to.oid});
    }
    await git(dir,['apply','--whitespace=nowarn','-'],edits);
    for (const [i,file] of files.entries()) {
      check(blob(await readFile(join(dir,String(i)))) === file.head_blob);
    }
    return {patch_id:patchIds[0],original_diff_sha256:digest(previous.raw),diff_sha256:digest(current.raw),files};
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}

function review(comment, input, pr, patchId, committed) {
  const {pr_number,comment_id,original_sha} = input;
  check(comment.id === comment_id && comment.user.login === repo.split('/')[0] && comment.author_association === 'OWNER' &&
    comment.issue_url === `https://api.github.com/repos/${repo}/issues/${pr_number}` &&
    comment.html_url === `${pr.html_url}#issuecomment-${comment_id}`);
  const when = time(comment.created_at);
  check(comment.created_at === comment.updated_at && when >= time(committed) && when < time(pr.merged_at));
  const body = comment.body;
  check(body.startsWith('**PASS · 独立 Codex 验收**\n') &&
    body.includes('基线 `'+pr.base.sha+'`，候选 `'+pr.head.sha+'`。对照原候选 `'+original_sha+'`') &&
    body.includes('两版补丁的 `git patch-id --stable` 均为 `'+patchId+'`。'));
  return {comment_url:comment.html_url,comment_created_at:comment.created_at,comment_sha256:digest(body)};
}

const deployment = 'Brain发布与版本确认';
const required = ['security','runtime-integration','CodeQL (python)','CodeQL (actions)','CodeQL (javascript-typescript)',
  'Check (scripts )','Check (ops )','Check (image )','Check (brain-integration )',
  ...Array.from({length:6},(_,i)=>`Check (brain-unit ${i+1})`),'源码保底通过'];

async function workflow(gh, pr, runId, ci) {
  const runPath = 'actions/runs/'+runId;
  const info = await gh(runPath);
  const target = ci ? pr.head.sha : pr.merge_commit_sha;
  check(info.id === runId && info.repository.full_name === repo && info.head_repository.full_name === repo &&
    info.head_sha === target && info.head_branch === (ci ? pr.head.ref : 'main') &&
    info.path === '.github/workflows/ci.yml' && info.name === 'CI · refs/'+(ci?`pull/${pr.number}/merge`:'heads/main') &&
    info.event === (ci?'pull_request':'push') && info.status === 'completed' && info.conclusion === 'success' &&
    id(info.workflow_id) && id(info.run_attempt));
  check(time(info.created_at) <= time(info.updated_at) &&
    (ci ? time(info.updated_at) <= time(pr.merged_at) : time(info.created_at) >= time(pr.merged_at)));
  const {jobs,total_count} = await gh(runPath+'/jobs?per_page=100');
  check(jobs.length === total_count && new Set(jobs.map(job=>job.id)).size === total_count);
  const names = new Map([...required.map(name=>[name,'success']),[deployment,ci?'skipped':'success'],
    ['Foundation正式发布验证','skipped']]);
  check(names.size === total_count);
  for (const job of jobs) {
    check(id(job.id) && job.run_id === runId && job.head_sha === target && job.run_attempt === info.run_attempt &&
      job.status === 'completed' && names.get(job.name) === job.conclusion && names.delete(job.name));
  }
  return {info,jobs:jobs.filter(job=>job.conclusion==='success').map(({name,id})=>({name,id})).sort((a,b)=>a.id-b.id)};
}

async function workflows(gh, input, pr) {
  const ci = await workflow(gh,pr,input.ci_run_id,true);
  const deploy = await workflow(gh,pr,input.deploy_run_id,false);
  check(ci.info.workflow_id === deploy.info.workflow_id);
  const job = deploy.jobs.find(job=>job.name === deployment);
  const log = await gh(`actions/jobs/${job.id}/logs`,'text');
  const lines = log.split(/\r?\n/).filter(line=>line.includes('Director 已核对运行版本'));
  const target = pr.merge_commit_sha;
  check(lines.length === 1 && lines[0].replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /,'') ===
    `Director 已核对运行版本 ${target}，主线目标 ${target}，Brain ${target}`);
  return {workflow_id:ci.info.workflow_id,ci_attempt:ci.info.run_attempt,ci_jobs:ci.jobs,deploy_jobs:deploy.jobs,
    deploy_attempt:deploy.info.run_attempt,deploy_job_id:job.id,deploy_log_sha256:digest(log),deployed_sha:target};
}

export async function verifyHistoricalGithub(input, gh = github) {
  try {
    validate(input);
    const {pr_number,branch,base_sha,original_sha,comment_id,ci_run_id,deploy_run_id} = input;
    const paths = [...input.paths].sort();
    const pr = await gh('pulls/'+pr_number);
    const main = pr.base.sha, head = pr.head.sha, merge = pr.merge_commit_sha;
    check([main,head,merge].every(sha) && new Set([base_sha,original_sha,main,head,merge]).size === 5);
    check(pr.number === pr_number && pr.html_url === `https://github.com/${repo}/pull/${pr_number}` &&
      pr.state === 'closed' && pr.merged === true && pr.changed_files === paths.length &&
      pr.head.repo.full_name === repo && pr.head.ref === branch && pr.base.repo.full_name === repo && pr.base.ref === 'main');
    const source = await gh('git/commits/'+head), landed = await gh('git/commits/'+merge);
    check(source.sha === head && source.parents.length === 2 && source.parents[0].sha === original_sha &&
      source.parents[1].sha === main && landed.sha === merge && landed.parents.length === 1 && landed.parents[0].sha === main &&
      sha(source.tree.sha) && source.tree.sha === landed.tree.sha);
    await ancestry(gh,merge,'main');
    await ancestry(gh,base_sha,main);
    const previous = await compare(gh,base_sha,original_sha,paths);
    const current = await compare(gh,main,head,paths);
    const patch = await replay(gh,previous,current,main,paths);
    const comment = review(await gh('issues/comments/'+comment_id),{pr_number,comment_id,original_sha},pr,patch.patch_id,source.committer.date);
    const runs = await workflows(gh,{ci_run_id,deploy_run_id},pr);
    return {pr_number,branch,base_sha,original_sha,main_sha:main,head_sha:head,merge_sha:merge,tree_sha:source.tree.sha,
      pr_url:pr.html_url,merged_at:pr.merged_at,paths,comment_id,ci_run_id,deploy_run_id,...patch,...comment,...runs};
  } catch {
    throw Error('HISTORICAL_GITHUB_UNCONFIRMED');
  }
}
