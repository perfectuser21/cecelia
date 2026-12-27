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
const verifyGitConfig = dir => {
  const keys=git(dir,'config','--no-includes','--null','--list').split('\0').filter(Boolean).map(x=>x.split('\n',1)[0].toLowerCase());
  if (keys.some(k=>/^(filter\.|include(?:if)?\.|diff\.|merge\.|alias\.|credential\.|core\.(?:fsmonitor|attributesfile|worktree|sshcommand|gitproxy))/.test(k) && !['core.fsmonitor','core.attributesfile'].includes(k))) fail();
  // The two injected safe overrides are present; any additional local value fails.
  for (const key of ['core.fsmonitor','core.attributesfile']) if (keys.filter(k=>k===key).length!==1) fail();
  const attrs=path.resolve(dir,git(dir,'rev-parse','--git-path','info/attributes').trim());
  if (fs.existsSync(attrs) || fs.existsSync(path.join(dir,'.git','info','attributes'))) fail();
  const names=git(dir,'ls-files','--cached','--others','-z').split('\0').filter(x=>/(^|\/)\.gitattributes$/.test(x));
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
  const response=await fetch(`${api}/api/brain/tasks/${task}/managed-workspace-resume?run_id=${run}`, {redirect:'error', signal:AbortSignal.timeout(10000)});
  if (response.status===204) process.exit(0);
  if (response.status!==200) fail();
  const body=await response.text(); if (Buffer.byteLength(body)>1024*1024) fail();
  const m=JSON.parse(body);
  const authority=async()=>{
    const r=await fetch(`${api}/api/brain/tasks/${task}/managed-workspace-resume?run_id=${run}`, {redirect:'error',signal:AbortSignal.timeout(10000)});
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
  if (m.schema_version!=='managed-workspace-resume/v1' || m.task_id!==task || m.new_run_id!==run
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
  const oldRoot=path.join(taskRoot,m.old_run_id), old=path.join(oldRoot,'repository');
  if (fs.realpathSync(old)!==old) fail();
  const adapter=path.resolve(script,'../../../..'), stateRun=path.dirname(adapter), stateTask=path.dirname(stateRun);
  if (path.basename(adapter)!=='.poteto-adapter' || path.basename(stateRun)!==run || path.basename(stateTask)!==task
      || fs.realpathSync(stateRun)!==stateRun) fail();
  const stateOld=path.join(stateTask,m.old_run_id);
  if (fs.realpathSync(stateOld)!==stateOld) fail();
  const request=json(components(stateOld,'request.json')), state=json(components(stateOld,'state.json'));
  const submitted=json(components(stateOld,'submitted.json'));
  if (request.task_id!==task || request.run_id!==m.old_run_id || request.repo!==m.repo || request.branch!==branch
      || request.machine_id!==m.old_machine_id || request.account_id!==m.old_account_id
      || state.status!=='exited' || submitted.run_id!==m.old_run_id || !Number.isSafeInteger(submitted.supervisor_pid)
      || submitted.supervisor_pid<=1) fail();
  try { process.kill(-submitted.supervisor_pid,0); fail(); } catch (e) { if (e.code!=='ESRCH') throw e; }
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
    local previous_usage ERR_FILE EVENTS usage
    previous_usage="$USAGE_BATCHES"
    USAGE_BATCHES="null"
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
}

run_codex_turn
