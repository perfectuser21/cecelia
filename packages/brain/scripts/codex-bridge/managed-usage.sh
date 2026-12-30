#!/usr/bin/env bash
# The fixed launcher copies this file, not newly added helper modules.
restore_managed_workspace() {
    node --input-type=module - "$TASK_ID" "$BOUND_RUN" "$BOUND_OWNER" "$BRANCH" "$PROJECT_ROOT" "$SCRIPT_DIR" "$BRAIN_API_URL" <<'NODE'
import fs from 'node:fs'; import path from 'node:path';
import { isDeepStrictEqual } from 'node:util'; import { execFileSync, spawnSync } from 'node:child_process';
const [task, run, owner, branch, project, script, api] = process.argv.slice(2);
const fail = () => { throw Error('managed_workspace_resume_unconfirmed'); };
const uuid = s => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s ?? '');
const gitEnv={PATH:'/usr/bin:/bin',HOME:'/var/empty',XDG_CONFIG_HOME:'/var/empty',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'};
const git = (dir, ...args) => execFileSync('/usr/bin/git', ['--no-optional-locks', '-C', dir, '-c', 'core.fsmonitor=false', '-c', 'core.filemode=true', '-c', 'core.attributesFile=/dev/null', '-c', 'core.hooksPath=/dev/null', ...args], {env:gitEnv,encoding:'utf8', maxBuffer: 16*1024*1024});
const verifyGitConfig = (dir, trackedOnly=false) => {
  const keys=git(dir,'config','--no-includes','--null','--list').split('\0').filter(Boolean).map(x=>x.split('\n',1)[0].toLowerCase());
  if (keys.some(k=>/^(filter\.|include(?:if)?\.|diff\.|merge\.|alias\.|credential\.|url\.|protocol\.|http\.|remote\..*\.(?:uploadpack|proxy|receivepack)$|core\.(?:fsmonitor|attributesfile|worktree|sshcommand|gitproxy|alternaterefscommand))/.test(k) && !['core.fsmonitor','core.attributesfile'].includes(k))) fail();
  // The two injected safe overrides are present; any additional local value fails.
  for (const key of ['core.fsmonitor','core.attributesfile']) if (keys.filter(k=>k===key).length!==1) fail();
  const attrs=path.resolve(dir,git(dir,'rev-parse','--git-path','info/attributes').trim());
  if (fs.existsSync(attrs) || fs.existsSync(path.join(dir,'.git','info','attributes'))) fail();
  const names=git(dir,'ls-files','--cached',...(trackedOnly?[]:['--others']),'-z').split('\0').filter(x=>/(^|\/)\.gitattributes$/.test(x));
  for (const name of names) {
    const file=components(dir,name); const st=regular(file,65536);
    if (st.uid!==process.getuid() || /(?:^|[\s=])filter(?:[=\s]|$)/m.test(fs.readFileSync(file,'utf8'))) fail();
  }
};
const regular = (p, max=16*1024*1024) => {
  const st=fs.lstatSync(p); if (!st.isFile() || st.nlink!==1 || st.size>max) fail();
  return st;
};
const components = (root, rel) => {
  let p=root;
  for (const part of rel.split('/')) { p=path.join(p,part); if (fs.lstatSync(p).isSymbolicLink()) fail(); }
  return p;
};
const verifyEntries=(dir,entries)=>{
    const markers=[`.dev-lock.${branch}`,`.dev-mode.${branch}`], deps=['node_modules/','apps/dashboard/node_modules/','packages/brain/node_modules/'];
    const emptyDeps=['apps/api/node_modules/','packages/mcp-readonly/node_modules/'];
    const found=[];
    for(const item of entries) {
      const kind=item.slice(0,3), name=item.slice(3);
      if (/^[MADT]  /.test(item)) continue;
      if ((kind==='?? ' || kind==='!! ') && markers.includes(name)) {found.push(name);continue;}
      if (kind==='!! ' && deps.includes(name)) {const p=components(dir,name.slice(0,-1)), st=fs.lstatSync(p);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()) fail();continue;}
      if (kind==='!! ' && emptyDeps.includes(name)) {
        const check=spawnSync('python3',['-c',`import os,sys
f=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:
 for part in sys.argv[2].split('/'):
  n=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=f);os.close(f);f=n
 s=os.fstat(f)
 if s.st_uid!=os.getuid(): sys.exit(1)
 with os.scandir(f) as entries:
  if next(entries,None) is not None: sys.exit(1)
finally: os.close(f)`,dir,name.slice(0,-1)],{stdio:'ignore'});
        if(check.status!==0) fail();continue;
      }
      fail();
    }
    if(found.length!==0 && (found.length!==2 || new Set(found).size!==2)) fail();
    for(const name of found) {
      const fd=fs.openSync(path.join(dir,name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
      try {const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||st.size>4096)fail();
        const lines=fs.readFileSync(fd,'utf8').split('\n');for(const [key,value] of [['branch',branch],['session_id',`CODEX_${task}`],['task_id',task]]) {
          const matches=lines.filter(x=>x.startsWith(`${key}:`));if(matches.length!==1||matches[0]!==`${key}: ${value}`)fail();
        }
      } finally {fs.closeSync(fd);}
    }
};
const json = p => {
  const fd=fs.openSync(p,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st=fs.fstatSync(fd);
    if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid() || st.size>65536) fail();
    return JSON.parse(fs.readFileSync(fd,'utf8'));
  } finally { fs.closeSync(fd); }
};
try {
  if (!uuid(task) || !uuid(run) || !owner) fail();
  const response=await fetch(`${api}/api/brain/tasks/${task}/managed-workspace-resume?run_id=${run}`, {redirect:'error', signal:AbortSignal.timeout(120000)});
  if (response.status===204) process.exit(0);
  if (response.status!==200) fail();
  const body=await response.text(); if (Buffer.byteLength(body)>1024*1024) fail();
  const m=JSON.parse(body);
  const authority=async()=>{
    const r=await fetch(`${api}/api/brain/tasks/${task}/managed-workspace-resume?run_id=${run}`, {redirect:'error',signal:AbortSignal.timeout(120000)});
    if (r.status!==200 || await r.text()!==body) fail();
  };
  const inventory=m.review_evidence?.operator_verified_inventory;
  const reasons=['非受管工作树','存在开发锁或心跳','缺少原单','原单标记格式未知','开发标记存在保留项或字段异常'];
  const fields=['schema_version','operator_verified','total','main','attached','kept','removed','reasons','list_sha256','report_sha256'];
  const exact=(v,keys)=>v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).sort().join(',')===[...keys].sort().join(',');
  const count=v=>Number.isSafeInteger(v) && v>=0;
  if (inventory!==undefined && (!exact(inventory,fields) || inventory.schema_version!=='worktree_inventory/v1' || inventory.operator_verified!==true
    || !['total','main','attached','kept','removed'].every(k=>count(inventory[k])) || !exact(inventory.reasons,reasons)
    || !reasons.every(k=>count(inventory.reasons[k])) || !/^[a-f0-9]{64}$/.test(inventory.list_sha256 ?? '') || !/^[a-f0-9]{64}$/.test(inventory.report_sha256 ?? '')
    || inventory.main+inventory.attached!==inventory.total || inventory.kept+inventory.removed!==inventory.attached
    || reasons.reduce((sum,k)=>sum+inventory.reasons[k],0)!==inventory.kept)) fail();
  const taskSnapshot=JSON.parse(process.env.MANAGED_RESUME_TASK_SNAPSHOT);
  if (!['managed-workspace-resume/v1','managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(m.schema_version) || m.task_id!==task || m.new_run_id!==run
      || !uuid(m.old_run_id) || m.old_run_id===run || m.claimed_by!==owner || m.branch!==branch
      || typeof m.claim_epoch!=='string' || !m.claim_epoch || taskSnapshot.id!==task
      || taskSnapshot.payload?.current_run_id!==run || taskSnapshot.claimed_by!==owner
      || m.repo!==taskSnapshot.payload?.base_repo || m.base_sha!==taskSnapshot.payload?.base_sha
      || !isDeepStrictEqual(m.scope,taskSnapshot.payload?.director_coding_scope)
      || !/^[a-f0-9]{40}$/.test(m.base_sha ?? '') || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(m.repo ?? '')
      || !m.scope || typeof m.scope!=='object' || Array.isArray(m.scope)
      || typeof m.old_machine_id!=='string' || !m.old_machine_id.trim() || typeof m.old_account_id!=='string' || !m.old_account_id.trim()
      || !Array.isArray(m.files) || m.files.length>1000) fail();
  const [org, repo]=m.repo.split('/');
  const newRoot=path.dirname(project), taskRoot=path.dirname(newRoot);
  if (path.basename(project)!=='repository' || path.basename(newRoot)!==run || path.basename(taskRoot)!==task
      || path.basename(path.dirname(taskRoot))!==repo || path.basename(path.dirname(path.dirname(taskRoot)))!==org
      || path.basename(path.dirname(path.dirname(path.dirname(taskRoot))))!=='registered-products'
      || fs.realpathSync(project)!==project) fail();
  const v3=m.schema_version==='managed-workspace-resume/v3';
  if (v3 && (!uuid(m.source_run_id) || [run,m.old_run_id].includes(m.source_run_id) || typeof m.source_machine_id!=='string' || !m.source_machine_id.trim() || typeof m.source_account_id!=='string' || !m.source_account_id.trim())) fail();
  const sourceRun=v3?m.source_run_id:m.old_run_id, oldRoot=path.join(taskRoot,sourceRun), old=path.join(oldRoot,'repository');
  if (fs.realpathSync(old)!==old) fail();
  const adapter=path.resolve(script,'../../../..'), stateRun=path.dirname(adapter), stateTask=path.dirname(stateRun);
  if (path.basename(adapter)!=='.poteto-adapter' || path.basename(stateRun)!==run || path.basename(stateTask)!==task
      || fs.realpathSync(stateRun)!==stateRun) fail();
  const verifyRun=(id,machine,account)=>{
    const dir=path.join(stateTask,id); if (fs.realpathSync(dir)!==dir) fail();
    const request=json(components(dir,'request.json')), state=json(components(dir,'state.json')), submitted=json(components(dir,'submitted.json'));
    if (request.task_id!==task || request.run_id!==id || request.repo!==m.repo || request.branch!==branch
        || request.machine_id!==machine || request.account_id!==account || state.status!=='exited'
        || submitted.run_id!==id || !Number.isSafeInteger(submitted.supervisor_pid) || submitted.supervisor_pid<=1) fail();
    try { process.kill(-submitted.supervisor_pid,0); fail(); } catch (e) { if (e.code!=='ESRCH') throw e; }
  };
  verifyRun(m.old_run_id,m.old_machine_id,m.old_account_id);
  if(v3) {
    verifyRun(sourceRun,m.source_machine_id,m.source_account_id);
    const e=m.restore_failure_evidence, failed=path.join(taskRoot,m.old_run_id,'repository');
    if (!exact(e,['schema_version','run_id','source_run_id','actor','phase','model_started','output_produced','workspace_clean','workspace_head','evidence_sha256'])
      || e.schema_version!=='managed-restore-failure-evidence/v1' || e.run_id!==m.old_run_id || e.source_run_id!==sourceRun
      || typeof e.actor!=='string' || !e.actor.trim() || e.phase!=='workspace_restore' || e.model_started!==false || e.output_produced!==false
      || e.workspace_clean!==true || e.workspace_head!==m.base_sha || !/^[a-f0-9]{64}$/.test(e.evidence_sha256??'') || fs.realpathSync(failed)!==failed) fail();
    verifyGitConfig(failed,true); verifyGitConfig(project,true);
    if (git(failed,'ls-files','-v','-z').split('\0').filter(Boolean).some(x=>!x.startsWith('H '))
      || git(failed,'symbolic-ref','--short','HEAD').trim()!==branch || git(failed,'rev-parse','HEAD').trim()!==m.base_sha
      || ![`https://github.com/${m.repo}`,`https://github.com/${m.repo}.git`,`git@github.com:${m.repo}.git`].includes(git(failed,'remote','get-url','origin').trim())
      || git(failed,'ls-files','--stage','-z')!==git(project,'ls-files','--stage','-z')
      ) fail();
    if (git(project,`--work-tree=${failed}`,'status','--porcelain=v1','-z','--ignored=matching','--untracked-files=normal','--ignore-submodules=none')!=='') fail();
  }
  if (m.schema_version==='managed-workspace-resume/v2' || v3) {
    const pr=m.pr, sha=x=>/^[a-f0-9]{40}$/.test(x??''), oldHead=m.old_checkout_head??m.pr?.head, updates=m.pr_updates??[];
    if (m.files.length!==0 || m.review_evidence?.workspace_clean!==true || !exact(pr,['repo','branch','base','number','url','head','main','merge_base','files'])
      || pr.repo!==m.repo || pr.branch!==branch || pr.base!==m.base_sha || !sha(pr.head) || !sha(pr.main) || !sha(pr.merge_base)
      || !Number.isSafeInteger(pr.number) || pr.number<1 || pr.number>999999999 || pr.url!==`https://github.com/${m.repo}/pull/${pr.number}`
      || !Array.isArray(pr.files) || pr.files.length>1000 || !/^[A-Za-z0-9._-]+$/.test(branch)) fail();
    if (!sha(oldHead) || !Array.isArray(updates) || m.pr_update!==undefined || (v3 && !sha(m.source_main))) fail();
    let cursor=oldHead, switched=false; const actions=new Set();
    for (const update of updates) {
      if (!exact(update,['schema_version','action_id','task_id','old_run_id','claimed_by','claim_epoch','repo','branch','pr_number','old_head','new_head','main'])
        || update.schema_version!=='managed-pr-update-verified/v1' || !uuid(update.action_id) || actions.has(update.action_id)
        || update.task_id!==task || !(update.old_run_id===sourceRun || (v3 && update.old_run_id===m.old_run_id)) || (switched && update.old_run_id!==m.old_run_id) || update.claimed_by!==owner || update.claim_epoch!==m.claim_epoch
        || update.repo!==m.repo || update.branch!==branch || update.pr_number!==pr.number || update.old_head!==cursor
        || !sha(update.new_head) || !sha(update.main) || update.new_head===cursor) fail();
      if (v3 && update.old_run_id===m.old_run_id) switched=true;
      actions.add(update.action_id); cursor=update.new_head;
    }
    if (cursor!==pr.head || (!v3 && updates.length>0 && updates[updates.length-1].main!==pr.main)) fail();
    for (const dir of [old,project]) {
      verifyGitConfig(dir,true);
      if (git(dir,'ls-files','-v','-z').split('\0').filter(Boolean).some(x=>!x.startsWith('H '))
        || git(dir,'symbolic-ref','--short','HEAD').trim()!==branch
        || git(dir,'rev-parse','HEAD').trim()!==(dir===old?oldHead:m.base_sha)
        || ![`https://github.com/${m.repo}`,`https://github.com/${m.repo}.git`,`git@github.com:${m.repo}.git`].includes(git(dir,'remote','get-url','origin').trim())) fail();
    }
    if (git(project,'status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none')!=='') fail();
    await authority();
    const fetchEnv={...gitEnv,PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',GH_PROMPT_DISABLED:'1',
      GIT_CONFIG_COUNT:'2',GIT_CONFIG_KEY_0:'credential.https://github.com.helper',GIT_CONFIG_VALUE_0:'',
      GIT_CONFIG_KEY_1:'credential.https://github.com.helper',GIT_CONFIG_VALUE_1:'!gh auth git-credential',
      ...(process.env.GH_TOKEN?{GH_TOKEN:process.env.GH_TOKEN}:{})};
    execFileSync('/usr/bin/git',['--no-optional-locks','-C',project,'-c','core.hooksPath=/dev/null','-c','http.followRedirects=false','-c','maintenance.auto=false','-c','gc.auto=0',
      'fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head','--',`https://github.com/${m.repo}.git`,
      `+refs/heads/${branch}:refs/cecelia/resume-head`,'+refs/heads/main:refs/cecelia/resume-main'],{env:fetchEnv,stdio:'ignore',timeout:120000});
    if (git(project,'rev-parse','refs/cecelia/resume-head').trim()!==pr.head || git(project,'rev-parse','refs/cecelia/resume-main').trim()!==pr.main
      || git(project,'merge-base',pr.main,pr.head).trim()!==pr.merge_base) fail();
    git(project,'merge-base','--is-ancestor',m.base_sha,pr.head);
    if(v3) git(project,'merge-base','--is-ancestor',m.source_main,pr.main);
    if(updates.length) {
      const rows=execFileSync('/usr/bin/git',['--no-optional-locks','-C',project,'-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','rev-list','--parents','--no-walk=unsorted','--stdin'],
        {env:gitEnv,input:updates.map(x=>x.new_head).join('\n')+'\n',encoding:'utf8',maxBuffer:16*1024*1024}).trim().split('\n');
      const parents=new Map(rows.map(row=>{const [commit,...p]=row.split(' ');return [commit,p.join(' ')];}));
      if(parents.size!==updates.length || updates.some(x=>parents.get(x.new_head)!==`${x.old_head} ${x.main}`)) fail();
      if(v3) for(const update of updates) git(project,'merge-base','--is-ancestor',update.main,pr.main);
    }
    const raw=git(project,'diff-tree','--no-commit-id','--no-renames','--no-ext-diff','--no-textconv','-r','--raw','-z',pr.merge_base,pr.head).split('\0');
    const actual=[];
    for(let i=0;i<raw.length-1;i+=2) {
      const entry=/^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([AM])$/.exec(raw[i]), file=raw[i+1];
      if (!entry || !file || Buffer.byteLength(file)>1024 || /[\x00-\x1f\x7f\\:]/.test(file) || file.split('/').some(x=>!x||x==='.'||x==='..'||x==='.git'||x.startsWith('-')) || !['100644','100755'].includes(entry[2]) || (entry[3]==='M' && !['100644','100755'].includes(entry[1]))
        || !Array.isArray(m.scope.exact_paths) || !Array.isArray(m.scope.path_prefixes)
        || !(m.scope.exact_paths.includes(file) || m.scope.path_prefixes.some(prefix=>typeof prefix==='string' && prefix.endsWith('/') && file.startsWith(prefix)))) fail();
      actual.push({path:file,status:entry[3]==='A'?'added':'modified'});
    }
    actual.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
    if (!isDeepStrictEqual(actual,pr.files)) fail();
    const temp=fs.mkdtempSync(path.join(newRoot,'.pr-index-')), index=path.join(temp,'index');
    const indexed=(...args)=>execFileSync('/usr/bin/git',['--no-optional-locks','-C',project,'-c','core.fsmonitor=false','-c','core.filemode=true',
      '-c','core.attributesFile=/dev/null','-c','core.hooksPath=/dev/null',...args],{env:{...gitEnv,GIT_INDEX_FILE:index},encoding:'utf8',maxBuffer:16*1024*1024});
    indexed('read-tree',oldHead);
    if (git(old,'ls-files','--stage','-z')!==indexed('ls-files','--stage','-z')) fail();
    verifyEntries(old,indexed('-c','status.renames=false',`--work-tree=${old}`,'status','--porcelain=v1','-z','--ignored=matching','--untracked-files=normal','--ignore-submodules=none').split('\0').filter(Boolean));
    await authority();
    git(project,'reset','--hard',pr.head);
    if(git(project,'rev-parse','HEAD').trim()!==pr.head || git(project,'status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none')!=='') fail();
    await authority();
    const dependencies=m.repo==='perfectuser21/cecelia'&&m.scope.domain==='ci_tests'&&m.scope.map_node==='F1'
      ?await (await import(path.join(script,'../coding-workflow/lib/codex-auth.mjs'))).prepareCiDependencies({project,pr,scope:m.scope,task:taskSnapshot,authority,git}):'';
    const review=inventory===undefined?'':'操作者核验的工作树盘点数据（只读）：'+JSON.stringify(Object.fromEntries(fields.map(k=>[k,inventory[k]])));
    console.log('PRv2:'+JSON.stringify({task_id:task,repo:pr.repo,pr_number:pr.number,pr_url:pr.url,head_sha:pr.head,base_sha:pr.base,run_id:run,claimed_by:owner,claim_epoch:m.claim_epoch,branch,review:review+dependencies}));
    process.exit(0);
  }
  for (const dir of [old,project]) {
    verifyGitConfig(dir);
    if (git(dir,'ls-files','-v','-z').split('\0').filter(Boolean).some(entry=>!entry.startsWith('H '))) fail();
    if (git(dir,'symbolic-ref','--short','HEAD').trim()!==branch || git(dir,'rev-parse','HEAD').trim()!==m.base_sha
        || ![`https://github.com/${m.repo}`,`https://github.com/${m.repo}.git`,`git@github.com:${m.repo}.git`].includes(git(dir,'remote','get-url','origin').trim())) fail();
  }
  if (git(old,'ls-files','--stage','-z')!==git(project,'ls-files','--stage','-z')) fail();
  if (git(project,'status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none')!=='') fail();
  const paths=new Set(), buffers=[];
  for (const f of m.files) {
    if (typeof f.path!=='string' || Buffer.byteLength(f.path)>1024 || !f.path || f.path.startsWith('/')
        || f.path.split('/').some(x=>!x || x==='.' || x==='..' || x==='.git') || /[\x00-\x1f\x7f\\:]/.test(f.path)
        || paths.has(f.path) || !/^[a-f0-9]{64}$/.test(f.sha256 ?? '') || !['100644','100755'].includes(f.mode)) fail();
    paths.add(f.path);
    const index=git(old,'ls-files','--stage','--',`:(literal)${f.path}`).trim();
    if (!index.startsWith(`${f.mode} `) || !index.endsWith(`\t${f.path}`) || index.includes('\n')) fail();
    const src=components(old,f.path), dest=components(project,f.path);
    const a=regular(src), b=regular(dest);
    buffers.push({...f,source_identity:[a.dev,a.ino],target_identity:[b.dev,b.ino]});
  }
  if (!/^[A-Za-z0-9._-]+$/.test(branch)) fail();
  const markerNames=[`.dev-lock.${branch}`,`.dev-mode.${branch}`];
  const untracked=git(project,`--work-tree=${old}`,'ls-files','--others','-z').split('\0').filter(Boolean);
  if (untracked.some(x=>!markerNames.includes(x)) || (untracked.length!==0 && untracked.length!==2)) fail();
  for (const name of untracked) {
    const fd=fs.openSync(path.join(old,name),fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st=fs.fstatSync(fd);
      if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid() || st.size>4096) fail();
      const lines=fs.readFileSync(fd,'utf8').split('\n');
      for (const [key,value] of [['branch',branch],['session_id',`CODEX_${task}`],['task_id',task]]) {
        const matches=lines.filter(x=>x.startsWith(`${key}:`));
        if (matches.length!==1 || matches[0]!==`${key}: ${value}`) fail();
      }
    } finally { fs.closeSync(fd); }
  }
  const status=git(project,`--work-tree=${old}`,'status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none').split('\0').filter(Boolean)
    .filter(x=>!(x.startsWith('?? ') && markerNames.includes(x.slice(3))));
  if (status.length!==paths.size || status.some(x=>!/^ M /.test(x) || !paths.has(x.slice(3)))) fail();
  await authority();
  const transfer=spawnSync('python3',['-c',String.raw`
import os, sys, json, stat, hashlib
p=json.load(sys.stdin)
flags=os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
opened=[]
def rootdir(name):
    fd=os.open('/', flags)
    for part in name.split('/'):
        if not part: continue
        nxt=os.open(part, flags, dir_fd=fd); os.close(fd); fd=nxt
    return fd
def fileat(root, name, mode):
    parts=name.split('/'); fd=os.dup(root)
    try:
        for part in parts[:-1]:
            nxt=os.open(part,flags,dir_fd=fd); os.close(fd); fd=nxt
        result=os.open(parts[-1],mode | os.O_NOFOLLOW,dir_fd=fd)
    finally: os.close(fd)
    st=os.fstat(result)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.getuid() or st.st_size > 16*1024*1024: raise ValueError('file')
    return result,st
try:
    src=rootdir(p['old']); dst=rootdir(p['project'])
    if os.fstat(src).st_uid != os.getuid() or os.fstat(dst).st_uid != os.getuid(): raise ValueError('owner')
    total=0
    for f in p['files']:
        a,sa=fileat(src,f['path'],os.O_RDONLY); b,sb=fileat(dst,f['path'],os.O_RDWR)
        opened.extend([a,b]);
        if [sa.st_dev,sa.st_ino]!=f['source_identity'] or [sb.st_dev,sb.st_ino]!=f['target_identity']: raise ValueError('identity')
        if sa.st_dev!=os.fstat(src).st_dev or sb.st_dev!=os.fstat(dst).st_dev: raise ValueError('device')
        if ('100755' if sa.st_mode & 0o111 else '100644')!=f['mode'] or ('100755' if sb.st_mode & 0o111 else '100644')!=f['mode']: raise ValueError('mode')
        data=b''
        while True:
            chunk=os.read(a,65536)
            if not chunk: break
            data+=chunk
            if len(data)>16*1024*1024: raise ValueError('size')
        total+=len(data)
        if total>64*1024*1024: raise ValueError('size')
        end=os.fstat(a)
        if (sa.st_dev,sa.st_ino,sa.st_size,sa.st_mtime_ns,sa.st_ctime_ns)!=(end.st_dev,end.st_ino,end.st_size,end.st_mtime_ns,end.st_ctime_ns) or hashlib.sha256(data).hexdigest()!=f['sha256']: raise ValueError('digest')
        f['bytes']=data; f['fd']=b
        f['target_state']=(sb.st_dev,sb.st_ino,sb.st_size,sb.st_mtime_ns,sb.st_ctime_ns,sb.st_mode,sb.st_nlink)
    for f in p['files']:
        s=os.fstat(f['fd'])
        if (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns,s.st_mode,s.st_nlink)!=f['target_state']: raise ValueError('target changed')
    for f in p['files']:
        os.ftruncate(f['fd'],0)
        view=memoryview(f['bytes'])
        while view:
            written=os.write(f['fd'],view)
            if written<=0: raise ValueError('short write')
            view=view[written:]
    for f in p['files']:
        fd=f['fd']; os.lseek(fd,0,os.SEEK_SET); before=os.fstat(fd); digest=hashlib.sha256()
        if before.st_size!=len(f['bytes']): raise ValueError('readback size')
        while True:
            chunk=os.read(fd,65536)
            if not chunk: break
            digest.update(chunk)
        after=os.fstat(fd)
        if (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns,before.st_mode,before.st_nlink)!=(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns,after.st_mode,after.st_nlink): raise ValueError('readback changed')
        if [after.st_dev,after.st_ino]!=f['target_identity'] or after.st_uid!=os.getuid() or after.st_nlink!=1 or not stat.S_ISREG(after.st_mode) or ('100755' if after.st_mode & 0o111 else '100644')!=f['mode'] or digest.hexdigest()!=f['sha256']: raise ValueError('readback mismatch')
except Exception:
    sys.exit(1)
finally:
    for fd in opened: os.close(fd)
`],{input:JSON.stringify({old,project,files:buffers}),encoding:'utf8'});
  if (transfer.status!==0) fail();
  await authority();
  if (inventory!==undefined) console.log('操作者核验的工作树盘点数据（只读）：'+JSON.stringify(Object.fromEntries(fields.map(k=>[k,inventory[k]]))));
} catch (error) { console.error('managed_workspace_resume_unconfirmed'); process.exit(1); }
NODE
}
verify_managed_pr_update() {
    MANAGED_PR_SNAPSHOT="$TASK_SNAPSHOT" node --input-type=module - "$BRAIN_API_URL" "$TASK_ID" "$BOUND_RUN" "$BOUND_OWNER" "$BRANCH" "$2" "$3" "$4" "$MANAGED_RESUME_PR" "${5:-}" <<'NODE'
import {isDeepStrictEqual} from 'node:util';
const [api,id,run,owner,branch,repo,pr,head,raw,expectedMain]=process.argv.slice(2);
try {
 const snapshot=JSON.parse(process.env.MANAGED_PR_SNAPSHOT), trusted=JSON.parse(raw), candidate=snapshot.result?.ship_candidate;
 if(snapshot.id!==id || snapshot.status!=='in_progress' || snapshot.claimed_by!==owner || snapshot.payload?.current_run_id!==run
   || snapshot.payload?.branch!==branch || snapshot.payload?.base_repo!==repo || snapshot.payload?.base_sha!==trusted.base_sha
   || snapshot.payload?.stop_requested || snapshot.payload?.cancel_requested || snapshot.payload?.owner_hold
   || snapshot.managed_delivery?.execution_authority?.state==='blocked' || ['expired','released','conflict'].includes(snapshot.managed_delivery?.lease_status)
   || (snapshot.lease_until!=null && !(Date.parse(snapshot.lease_until)>Date.now()))
   || candidate?.task_id!==id || candidate.actor!==owner || candidate.current_run_id!==run || candidate.repo!==repo
   || String(candidate.pr_number)!==pr || candidate.pr_url!==trusted.pr_url || candidate.head_sha!==head) throw Error();
 const read=async (url,timeout=10000)=>{const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(timeout)});if(r.status!==200)throw Error();return r.json();};
 const taskUrl=`${api}/api/brain/tasks/${id}`, first=await read(taskUrl);
 if(!isDeepStrictEqual(first,snapshot))throw Error();
 const proof=await read(`${api}/api/brain/tasks/${id}/managed-pr-candidate?run_id=${encodeURIComponent(run)}`,120000);
 if(proof.schema_version!=='managed-workspace-resume-candidate/v1'||proof.verdict!=='pass'||proof.task_id!==id||proof.run_id!==run
   ||proof.claimed_by!==owner||proof.claim_epoch!==trusted.claim_epoch||proof.repo!==repo||proof.branch!==branch
   ||String(proof.pr_number)!==pr||proof.pr_url!==trusted.pr_url||proof.head_sha!==head||!/^[a-f0-9]{40}$/.test(proof.main_sha??'')
   ||(expectedMain && proof.main_sha!==expectedMain))throw Error();
 if(!isDeepStrictEqual(await read(taskUrl),snapshot))throw Error();
} catch {process.exit(1);}
NODE
}
register_resume_candidate() {
    [[ "${MANAGED_CECELIA_RESUME:-}" == true ]] || return 0
    local repo number head work artifact pr current guard uncertain=0 deadline remaining digest main patch
    IFS=$'\t' read -r repo number head < <(jq -er '[.repo,.pr_number,.head_sha] | select(all(.[]; . != null and . != false)) | @tsv' <<< "$MANAGED_RESUME_PR") || return 1
    TASK_SNAPSHOT=$(read_task) || return 1; require_runner_binding
    guard=$(curl -fsS --max-time 120 "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}/managed-pr-candidate-capability?run_id=${BOUND_RUN}") || return 1
    jq -e --argjson t "$MANAGED_RESUME_PR" '
      .schema_version == "managed-candidate-patch/v1" and .task_id == $t.task_id and .run_id == $t.run_id
      and .claimed_by == $t.claimed_by and .claim_epoch == $t.claim_epoch' <<< "$guard" >/dev/null || return 1
    if [[ "$(jq -r '.result.ship_candidate.head_sha // ""' <<< "$TASK_SNAPSHOT")" == "" || "$(jq -r '.result.ship_candidate.head_sha // ""' <<< "$TASK_SNAPSHOT")" == "$head" ]] || jq -e '.candidate_refresh != null' <<< "$guard" >/dev/null; then
      current=$(curl -fsS --max-time 120 "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}/managed-workspace-resume?run_id=${BOUND_RUN}") || return 1
      jq -e --argjson t "$MANAGED_RESUME_PR" '
      .task_id == $t.task_id and .new_run_id == $t.run_id
      and .claimed_by == $t.claimed_by and .claim_epoch == $t.claim_epoch and .repo == $t.repo and .branch == $t.branch
      and .pr.number == $t.pr_number and .pr.url == $t.pr_url and .pr.head == $t.head_sha' <<< "$current" >/dev/null || return 1
    fi
    if jq -e '.candidate == null and (.candidate_rebind != null or .candidate_refresh != null)' <<< "$guard" >/dev/null; then main=$(jq -er '.pr.main | select(test("^[a-f0-9]{40}$"))' <<< "$current") || return 1; node "$SCRIPT_DIR/../coding-workflow/lib/codex-auth.mjs" --rebind-managed-candidate "$BRAIN_API_URL" "$TASK_ID" "$BOUND_RUN" "$BOUND_OWNER" "$MANAGED_RESUME_PR" "$main" || return 1; TASK_SNAPSHOT=$(read_task) || return 1; require_runner_binding; guard=$(curl -fsS --max-time 120 "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}/managed-pr-candidate-capability?run_id=${BOUND_RUN}") || return 1; fi
    if jq -e '.result.ship_candidate != null' <<< "$TASK_SNAPSHOT" >/dev/null; then
      local candidate_head; candidate_head=$(jq -er '.result.ship_candidate.head_sha | select(test("^[a-f0-9]{40}$"))' <<< "$TASK_SNAPSHOT") || return 1
      main=$(jq -er '.candidate.main_sha | select(test("^[a-f0-9]{40}$"))' <<< "$guard") || return 1
      if [[ "$candidate_head" != "$head" ]]; then
        source "${BASH_SOURCE[0]}" --verify-pr-update "$repo" "$number" "$candidate_head" "$main" || return 1
      else
        [[ "$(jq -er '.pr.main' <<< "$current")" == "$main" ]] || return 1
      fi
      verify_resume_candidate_readback "$guard" "$main" "$candidate_head" && verify_resume_clean_checkout "$candidate_head" "$head"
      return $?
    fi
    jq -e '.candidate == null' <<< "$guard" >/dev/null || return 1
    jq -e --arg run "$BOUND_RUN" --arg owner "$BOUND_OWNER" --arg branch "$BRANCH" '
      .status == "in_progress" and .claimed_by == $owner and .payload.current_run_id == $run
      and .payload.branch == $branch and (.payload.stop_requested | not) and (.payload.cancel_requested | not)
      and (.payload.owner_hold | not) and .result.ship_candidate == null' <<< "$TASK_SNAPSHOT" >/dev/null || return 1
    pr=$(python3 - "$number" "$repo" <<'PYGH'
import subprocess,sys
try:
 r=subprocess.run(['gh','pr','view',sys.argv[1],'--repo',sys.argv[2],'--json','number,url,state,headRefName,headRefOid,isCrossRepository,baseRefOid'],capture_output=True,timeout=30,check=True)
 if len(r.stdout)>1048576: raise ValueError()
 sys.stdout.buffer.write(r.stdout)
except (subprocess.SubprocessError,ValueError,OSError): sys.exit(1)
PYGH
    ) || return 1
    jq -e --argjson n "$number" --arg repo "$repo" --arg branch "$BRANCH" --arg head "$head" '
      .number == $n and .url == ("https://github.com/"+$repo+"/pull/"+($n|tostring)) and .state == "OPEN"
      and .headRefName == $branch and .headRefOid == $head and .isCrossRepository == false
      and (.baseRefOid | type == "string" and test("^[a-f0-9]{40}$"))' <<< "$pr" >/dev/null || return 1
    [[ "$(git -C "$PROJECT_ROOT" rev-parse HEAD)" == "$head" ]] || return 1
    work=$(cd "$SCRIPT_DIR/../../../.." && cd .. && pwd -P) || return 1
    [[ "${work##*/}" == "$BOUND_RUN" ]] || return 1
    work=$(umask 077; mktemp -d "$work/.candidate-observation.XXXXXXXX") || return 1
    artifact="$work/pr.json"
    jq -cS '{number,url,state,headRefName,headRefOid,isCrossRepository,baseRefOid}' <<< "$pr" > "$artifact" || return 1
    digest=$(node -e 'const f=require("fs"),c=require("crypto");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$artifact") || return 1
    main=$(jq -er '.pr.main' <<< "$current") || return 1
    patch=$(jq -n --argjson t "$MANAGED_RESUME_PR" --arg path "$artifact" --arg sha "$digest" --arg n "$number" '
      {result:{ship_candidate:{schema_version:1,stage:"candidate",task_id:$t.task_id,current_run_id:$t.run_id,
        actor:$t.claimed_by,repo:$t.repo,branch:$t.branch,pr_number:$t.pr_number,pr_url:$t.pr_url,head_sha:$t.head_sha,
        pr_state:"OPEN",merged:false,recorded_at:(now|todateiso8601),dod_evidence:{},
        facts:[("已只读核对同仓 PR #"+$n+" 的当前 HEAD "+$t.head_sha)],
        evidence:[{path:$path,sha256:$sha,command:("gh pr view "+$n+" --repo "+$t.repo+" --json number,url,state,headRefName,headRefOid,isCrossRepository,baseRefOid"),result:"OBSERVED"}]}}}') || return 1
    curl -fsS --max-time 5 -X PATCH -H 'Content-Type: application/json' --data-binary "$patch" \
      "$BRAIN_API_URL/api/brain/tasks/$TASK_ID" >/dev/null || uncertain=1
    deadline=$((SECONDS+120))
    while (( SECONDS < deadline )); do
      remaining=$((deadline-SECONDS)); (( remaining > 10 )) && remaining=10
      TASK_SNAPSHOT=$(curl -fsS --max-time "$remaining" "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}") || return 1
      require_runner_binding
      jq -e '(.payload.stop_requested | not) and (.payload.cancel_requested | not) and (.payload.owner_hold | not)' <<< "$TASK_SNAPSHOT" >/dev/null || return 1
      if jq -e --arg id "$TASK_ID" --arg run "$BOUND_RUN" --arg owner "$BOUND_OWNER" --arg repo "$repo" --argjson n "$number" --arg head "$head" --arg artifact "$artifact" --arg digest "$digest" '
        .result.ship_candidate as $c | .status == "in_progress" and .payload.current_run_id == $run and .claimed_by == $owner
        and (.payload.stop_requested | not) and (.payload.cancel_requested | not) and (.payload.owner_hold | not)
        and $c.task_id == $id and $c.current_run_id == $run and $c.actor == $owner and $c.repo == $repo
        and $c.pr_number == $n and $c.head_sha == $head and $c.pr_state == "OPEN" and $c.merged == false
        and ($c.dod_evidence | type == "object" and length == 0)
        and ($c.evidence | type == "array" and length == 1 and .[0].path == $artifact and .[0].sha256 == $digest and .[0].result == "OBSERVED")' <<< "$TASK_SNAPSHOT" >/dev/null; then
        remaining=$((deadline-SECONDS)); (( remaining > 0 )) || return 1
        guard=$(curl -fsS --max-time "$remaining" "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}/managed-pr-candidate-capability?run_id=${BOUND_RUN}") || return 1
        verify_resume_candidate_readback "$guard" "$main" "$head" || return 1
        [[ "$(git -C "$PROJECT_ROOT" rev-parse HEAD)" == "$head" ]] || return 1
        return 0
      fi
      [[ "$uncertain" == 1 ]] || return 1
      sleep 1
    done
    return 1
}
if [[ "${1:-}" == --register-resume-candidate ]]; then
    register_resume_candidate
    return $?
fi
if [[ "${1:-}" == --verify-pr-update ]]; then
    verify_managed_pr_update "$@"
    return $?
fi
if [[ "${1:-}" == --workspace-restore ]]; then
    restore_managed_workspace
    return $?
fi
if [[ "$RETRY_COUNT" == 1 ]]; then
    USAGE_FILE="$(dirname "$CODEX_MANAGED_ARGS_FILE")/usage.json"
    USAGE_BATCHES=""
    save_usage() {
        if [[ -n "$USAGE_BATCHES" ]]; then
            (umask 077; jq -cs . <<< "$USAGE_BATCHES" > "$USAGE_FILE") || true
        fi
    }
    trap save_usage EXIT
fi

run_codex_turn() {
    local previous_usage ERR_FILE EVENTS usage review_state observer_pid=""
    if [[ -n "${MANAGED_PR_OBSERVATION_PATH:-}" ]]; then node "$SCRIPT_DIR/../coding-workflow/lib/codex-auth.mjs" --observe-managed-pr "${MANAGED_PR_OBSERVATION_PATH%/*}" "$WORKTREE_BASE" "$BRAIN_API_URL" "$TASK_ID" "$BOUND_RUN" "$BOUND_OWNER" "${MANAGED_PR_WATCH_INPUT:-$MANAGED_RESUME_PR}" & observer_pid=$!; fi
    if [[ "${MANAGED_CECELIA_RESUME:-}" == true ]]; then
        review_state=$(node "$SCRIPT_DIR/../fleet-worker/managed-coding-repositories.cjs" --wait-observation "$MANAGED_PR_OBSERVATION_PATH" "$BRAIN_API_URL" "$MANAGED_RESUME_PR" "$observer_pid" "$CODEX_MODEL" "$CODEX_REASONING_EFFORT" <<< "$TASK_SNAPSHOT") || { kill "$observer_pid" 2>/dev/null || true; wait "$observer_pid" 2>/dev/null || true; return 1; }
        CODEX_PROMPT+=$'\n'"$review_state"
    fi
    previous_usage="$USAGE_BATCHES"; USAGE_BATCHES="null"
    if ERR_FILE=$(mktemp "$(dirname "$CODEX_MANAGED_ARGS_FILE")/.stderr.XXXXXXXX"); then
        EVENTS=$(cd "$PROJECT_ROOT" && {
            CODEX_HOME="$CODEX_HOME" "$CODEX_BIN" exec --model "$CODEX_MODEL" --json \
                "${CODEX_TURN_ARGS[@]}" "$CODEX_PROMPT" 2>"$ERR_FILE" |
                jq -Rc '. as $line | try fromjson catch {type:"invalid",line:$line} |
                    if .type=="turn.completed" then {usage:(.usage | {input_tokens,output_tokens,cached_input_tokens})}
                    elif .type=="item.completed" and .item.type=="agent_message" then {message:.item.text}
                    elif .type=="error" then {message:.message}
                    elif .type=="turn.failed" then {message:.error.message}
                    elif .type=="invalid" then
                        {message:(.line | [match("Quota exceeded|model (is not supported|not found)|failed to authenticate";"i").string][0] // "[redacted]")}
                    else empty end'
            exit "${PIPESTATUS[0]}"
        }) || CODEX_EXIT_CODE=$?
        usage=$(jq -cs '[.[] | select(has("usage")) | .usage]' <<< "$EVENTS") || usage=null
        USAGE_BATCHES="$previous_usage"$'\n'"$usage"
        CODEX_OUTPUT=$(jq -r '.message // empty' <<< "$EVENTS") || CODEX_OUTPUT=""
        CODEX_OUTPUT+=$'\n'"$(cat "$ERR_FILE")"
        rm -f "$ERR_FILE"
    else
        CODEX_OUTPUT=$(cd "$PROJECT_ROOT" && CODEX_HOME="$CODEX_HOME" "$CODEX_BIN" exec \
            --model "$CODEX_MODEL" \
            "${CODEX_TURN_ARGS[@]}" \
            "$CODEX_PROMPT" 2>&1) || CODEX_EXIT_CODE=$?
    fi
    if [[ -n "$observer_pid" ]]; then kill "$observer_pid" 2>/dev/null || true; wait "$observer_pid" 2>/dev/null || true; fi
}
run_codex_turn
