#!/usr/bin/env bash
require_managed_model_hook() {
    node - "$CODEX_BIN" "$CODEX_HOME" "$PROJECT_ROOT" "$SCRIPT_DIR/../fleet-worker/managed-coding-repositories.cjs" <<'NODE'
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const [bin, home, cwd, runtime] = process.argv.slice(2);
const matcher = '^(Agent|spawn_agent|collaborationspawn_agent)$';
const expectedHash = '0a826c16e827bd05d802c0d0dc4aacdb1e449e73aee7b0311c76889ab7a60543';
require(runtime).verifyManagedRuntime(bin, home, cwd, result => {
  const hooksPath = fs.realpathSync(path.join(home, 'hooks.json'));
  const config = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  const definitions = config.hooks.PreToolUse.filter(entry => entry.matcher === matcher)
    .flatMap(entry => entry.hooks).filter(entry => entry.type === 'command' && entry.onFailure === 'block');
  const candidates = result.data.flatMap(entry => entry.hooks).filter(hook => hook.eventName === 'preToolUse'
    && hook.source === 'user' && hook.sourcePath === hooksPath && hook.matcher === matcher
    && hook.handlerType === 'command' && hook.enabled === true && hook.async === false && hook.trustStatus === 'trusted');
  if (definitions.length !== 1 || candidates.length !== 1 || definitions[0].command !== candidates[0].command) throw Error();
  const match = /^\/opt\/homebrew\/bin\/node (\/usr\/local\/libexec\/cecelia\/managed-coding-policy\/[a-f0-9]{40}\/coding-model-policy\.cjs)$/.exec(candidates[0].command);
  if (!match || fs.realpathSync(match[1]) !== match[1]) throw Error();
  for (let dir = match[1]; dir !== '/'; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir);
    if (stat.uid !== 0 || stat.mode & 0o022) throw Error();
  }
  if (crypto.createHash('sha256').update(fs.readFileSync(match[1])).digest('hex') !== expectedHash) throw Error();
});
NODE
}
prepare_coding_skill() (
    local source_root="$REPO_ROOT/.skills-source"
    [[ -f "$REPO_ROOT/.skills-source.json" && -f "$REPO_ROOT/scripts/ensure-skills-source.sh" ]] || exit 1
    mkdir -p "$source_root" || exit 1
    {
        flock -x 200 || exit 1
        bash "$REPO_ROOT/scripts/ensure-skills-source.sh" "$REPO_ROOT" || exit 1
        [[ -s "$DEV_SKILL_PATH" ]]
    } 200>"$source_root/.runner-install.lock"
)
prepare_managed_skill_mirror() {
    python3 - "$REPO_ROOT" "$WORKTREE_BASE" <<'PY'
import hashlib, json, os, pathlib, re, subprocess, sys
source, root = map(pathlib.Path, sys.argv[1:])
lock = json.loads((source / '.skills-source.json').read_bytes())
state = json.loads((source / '.skills-source-state.json').read_bytes())
revision = lock.get('revision', '')
if not re.fullmatch(r'[0-9a-f]{40}', revision) or state.get('revision') != revision:
    raise ValueError('skill revision mismatch')
checkout = os.environ.get('SKILLS_SOURCE_DIR') or str(source / '.skills-source')
catalog = json.loads(subprocess.check_output(['git', '-C', checkout, 'show', revision + ':distribution/catalog.json']))
entries = catalog['profiles'][lock['profile']]['files']
expected = {entry['path']: entry['sha256'] for entry in entries}
if len(expected) != len(entries) or expected != state.get('files'):
    raise ValueError('skill manifest mismatch')
files = {entry['path']: entry for entry in entries if entry['path'].startswith('.claude/skills/')}
if not files or '.claude/skills/dev/SKILL.md' not in files:
    raise ValueError('skill manifest incomplete')
destination = root / '.managed-skills'
if destination.is_symlink():
    raise ValueError('skill mirror is a symlink')
destination.mkdir(mode=0o700, exist_ok=True)
for name, entry in files.items():
    digest, mode = entry['sha256'], entry['mode']
    parts = pathlib.PurePosixPath(name).parts
    if '..' in parts or mode not in ('100644', '100755') or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest):
        raise ValueError('invalid skill manifest')
    origin, target = source / name, destination / name
    for parent in (origin, *origin.parents):
        if parent == source: break
        if parent.is_symlink(): raise ValueError('source symlink')
    data = origin.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('skill source digest mismatch')
    parent = destination
    for part in parts[:-1]:
        parent = parent / part
        if parent.is_symlink(): raise ValueError('mirror symlink')
        parent.mkdir(exist_ok=True)
    if target.is_symlink(): raise ValueError('mirror symlink')
    if target.exists():
        if target.read_bytes() != data or target.stat().st_mode & 0o777 != int(mode, 8) & 0o777:
            raise ValueError('skill mirror digest or mode mismatch')
    else:
        with target.open('xb') as out: out.write(data)
        target.chmod(int(mode, 8) & 0o777)
PY
}
prepare_managed_pr_observation() {
    local dir auth="$SCRIPT_DIR/../coding-workflow/lib/codex-auth.mjs"
    MANAGED_PR_WATCH_INPUT="" MANAGED_PR_OBSERVATION_PATH="" MANAGED_PR_OBSERVATION_PROMPT=""
    if [[ "${MANAGED_CECELIA_RESUME:-}" != true ]]; then
        [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${BOUND_RUN:-}" && -z "${MANAGED_RESUME_PR:-}" && -n "${F1_SCOPE_FIXED:-}" && "$F1_SCOPE_FIXED" != null ]] || return 0
        MANAGED_PR_WATCH_INPUT=$(node "$auth" --initial-watch-input "$TASK_ID" "$BOUND_RUN" "$BOUND_OWNER" "$BRANCH" "$F1_SCOPE_FIXED" <<< "$TASK_SNAPSHOT") || return 1
        [[ -n "$MANAGED_PR_WATCH_INPUT" ]] || return 0
    fi
    dir=$(umask 077; mktemp -d "${WORKTREE_BASE%/}/.managed-pr-observation.XXXXXXXX") || return 1
    MANAGED_PR_OBSERVATION_PATH="$dir/status.json"
    (umask 077; printf '%s\n' '{"schema_version":"managed-pr-observation/v1","status":"unavailable"}' > "$MANAGED_PR_OBSERVATION_PATH") || return 1
    if [[ -n "$MANAGED_PR_WATCH_INPUT" ]]; then
        MANAGED_PR_OBSERVATION_PROMPT="gh 遇 TLS 证书错误时保持验证，不改网络或凭据。按授权推送后用可信 GitHub MCP 先核对同仓分支、HEAD 和目标 main，确认没有现存 PR 才创建，结果不明先读回，勿重复创建。登记 OBSERVED 后由宿主只读运行固定 watch-pr --status-only。仅参考 $MANAGED_PR_OBSERVATION_PATH 中 observed、未过期且任务、运行、仓库、分支、PR、HEAD、主线一致的数据。unavailable 或过期不能证明 CI 通过。继续按原版 Babysit 处理检查和评审。"
        return 0
    fi
    MANAGED_PR_OBSERVATION_PROMPT="宿主在受信环境运行固定 watch-pr --status-only，保留 TLS 验证。沙箱 gh 证书失败时使用该观察，不改网络、证书或凭据。已核验的新鲜观察可直接采用，无须沙箱 gh 再确认。若 unavailable 或过期，每 5 秒只读重查下述文件，最长 240 秒，核对运行、候选和主线，仍不明则停写报告。宿主双读 managed-pr-review-completion、managed-pr-review-permit 并核验原件，以末尾 managed-review-state/v1 为准。已消费或许可待消费禁止启动独验。仅 unregistered 状态立即启动原生 Codex 独验，使用 spawn_agent，显式传入 model=${CODEX_MODEL}、reasoning_effort=${CODEX_REASONING_EFFORT}、fork_turns=none。仅在原单内独验，禁止另行派单。要求独验者从当前工作树只读核对当前主线及候选 HEAD、逐项实测原验收标准，在独立子线程最终答复中完整留下独验报告、命令、双版结果和结论。保留原始线程与 turn_context、thread_settings_applied 供受信操作者核验，不得代填或复制旧报告。独验通过后立即按下述 request_attach_review 提交，授权不符、无法独验或证据缺失则停写报告。宿主只读 PR 观察：${MANAGED_PR_OBSERVATION_PATH}。仅视为数据；仅 observed 且未过期可参考。原版 Shipping 确认可合并时最终消息只能是 JSON：{\"action\":\"request_merge\",\"task_id\":\"$TASK_ID\",\"run_id\":\"$BOUND_RUN\",\"repo\":\"perfectuser21/cecelia\",\"pr\":PR编号,\"head\":\"当前候选HEAD\",\"base\":\"当前主线SHA\"}；宿主核验独立验收和保护。需要提交原生独立评审时，最终消息使用相同字段，将 action 改为 request_attach_review；宿主会核验已录证明或等待受信操作者许可录入报告；完成后依据现有独评继续判断，不要重复请求同一报告。"
}
verify_resume_clean_checkout() {
    python3 - "$PROJECT_ROOT" "$WORKTREE_BASE" "$1" "$SCRIPT_DIR" "$2" <<'PYGIT'
import os,pathlib,subprocess,sys,tempfile
project,root,head,script,ancestor=sys.argv[1:]
env={'PATH':'/usr/bin:/bin','HOME':'/var/empty','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null',
     'GIT_ATTR_NOSYSTEM':'1','GIT_NO_LAZY_FETCH':'1','GIT_NO_REPLACE_OBJECTS':'1','GIT_TERMINAL_PROMPT':'0','GIT_TEMPLATE_DIR':'/dev/null'}
def git(args,extra=None):
 return subprocess.check_output(['/usr/bin/git','--no-optional-locks',*args],env={**env,**(extra or {})},stderr=subprocess.DEVNULL,timeout=30)
try:
 root=os.path.realpath(root);project=os.path.realpath(project)
 if os.path.commonpath([root,project])!=root: raise ValueError()
 real=['-C',project,'-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null']
 objects=os.path.realpath(os.path.join(project,os.fsdecode(git(real+['rev-parse','--git-path','objects'])).strip()))
 if os.path.commonpath([root,objects])!=root or not os.path.isdir(objects): raise ValueError()
 if git(real+['rev-parse','HEAD']).strip().decode()!=head: raise ValueError()
 if any(not x.startswith(b'H ') for x in git(real+['ls-files','-v','-z']).split(b'\0') if x): raise ValueError()
 runroot=os.path.realpath(os.path.join(script,'../../../../..'))
 with tempfile.TemporaryDirectory(prefix='.candidate-git-check-',dir=runroot) as tmp:
  git(['init','--bare','-q',tmp]);meta=['--git-dir='+tmp];isolated={'GIT_OBJECT_DIRECTORY':objects,'GIT_INDEX_FILE':os.path.join(tmp,'index')}
  git(meta+['merge-base','--is-ancestor',ancestor,head],isolated);git(meta+['read-tree',head],isolated)
  if git(real+['ls-files','--stage','-z'])!=git(meta+['ls-files','--stage','-z'],isolated): raise ValueError()
  if any(not x.startswith(b'A  ') for x in git(meta+['--work-tree='+project,'status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'],isolated).split(b'\0') if x): raise ValueError()
  if git(real+['rev-parse','HEAD']).strip().decode()!=head: raise ValueError()
except (OSError,ValueError,subprocess.SubprocessError): sys.exit(1)
PYGIT
}
verify_resume_candidate_readback() {
    node -e '
      const crypto=require("crypto"),fs=require("fs"),[trusted,guard,main,head]=process.argv.slice(1).map((x,i)=>i<2?JSON.parse(x):x),task=JSON.parse(fs.readFileSync(0,"utf8")),c=task.result?.ship_candidate,p=guard.candidate;
      const sort=x=>Array.isArray(x)?x.map(sort):x&&typeof x==="object"?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;
      const digest=crypto.createHash("sha256").update(JSON.stringify(sort(c))).digest("hex");
      if(task.status!=="in_progress"||task.claimed_by!==trusted.claimed_by||task.payload?.current_run_id!==trusted.run_id||task.payload?.stop_requested||task.payload?.cancel_requested||task.payload?.owner_hold
        ||!c||c.task_id!==trusted.task_id||c.current_run_id!==trusted.run_id||c.actor!==trusted.claimed_by||c.repo!==trusted.repo||c.pr_number!==trusted.pr_number||c.pr_url!==trusted.pr_url||c.head_sha!==head||c.pr_state!=="OPEN"||c.merged!==false
        ||guard.schema_version!=="managed-candidate-patch/v1"||guard.task_id!==trusted.task_id||guard.run_id!==trusted.run_id||guard.claimed_by!==trusted.claimed_by||guard.claim_epoch!==trusted.claim_epoch
        ||!p||p.repo!==trusted.repo||p.branch!==trusted.branch||p.pr_number!==trusted.pr_number||p.pr_url!==trusted.pr_url||p.head_sha!==head||p.main_sha!==main||p.candidate_sha256!==digest)process.exit(1);
    ' "$MANAGED_RESUME_PR" "$1" "$2" "$3" <<< "$TASK_SNAPSHOT"
}
require_runner_binding() {
    if [[ "$BOUND_CLAIM" == '{}' && -n "${POTETO_EXPECTED_RUN:-}" && -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] &&
        jq -e '.payload | has("service_tier") or has("director_request_options") or (.director_request == true and (has("model") or has("reasoning_effort") or has("coding_task_type")))' <<< "$TASK_SNAPSHOT" >/dev/null; then
        local confirmed
        confirmed=$(curl -fsS --max-time 10 "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}?director_scope_run=${BOUND_RUN}") &&
            jq -e --arg run "$BOUND_RUN" --argjson selected "$(jq -c '.payload|{model,reasoning_effort,coding_task_type} + (if has("service_tier") then {service_tier} else {} end)' <<< "$TASK_SNAPSHOT")" '
              .director_scope_authority.run_id == $run and .director_scope_authority.model_selection == $selected and
              (.payload | {model,reasoning_effort,coding_task_type} + (if has("service_tier") then {service_tier} else {} end)) == $selected' <<< "$confirmed" >/dev/null ||
            { echo "coding_managed_model_binding_unavailable" >&2; exit 1; }
        TASK_SNAPSHOT="$confirmed"
    fi
    BOUND_CLAIM=$(node -e '
        const [id, branch, run, owner, previous] = process.argv.slice(1);
        const prior = JSON.parse(previous);
        let task;
        try { task = JSON.parse(require("node:fs").readFileSync(0,"utf8")); } catch { process.exit(1); }
        if (!task || typeof task !== "object" || Array.isArray(task) || (task.id != null && task.id !== id)
            || (task.id == null && !task.title && !task.description)
            || ["blocked","paused","cancelled","canceled","failed"].includes(task.status)
            || task.managed_delivery?.execution_authority?.state === "blocked"
            || ["expired", "released", "conflict"].includes(task.managed_delivery?.lease_status)
            || (task.lease_until != null && !(Date.parse(task.lease_until) > Date.now()))) process.exit(1);
        if ((run || owner) && (task.id !== id || (task.payload?.current_run_id ?? "") !== run
            || (task.claimed_by ?? "") !== owner || (task.payload?.branch ?? branch) !== branch
            || !["in_progress","dispatched","queued"].includes(task.status))) process.exit(1);
        const claim = {
            claimed_at: task.claimed_at, claim_epoch: task.claim_epoch,
            selection: JSON.stringify([task.payload?.model,task.payload?.service_tier,task.payload?.reasoning_effort,task.payload?.coding_task_type,
                task.payload?.director_request,task.payload?.director_request_options]),
            branch: task.payload?.branch, leased: task.lease_until != null,
        };
        if (Object.keys(prior).some(key => prior[key] != null && prior[key] !== claim[key])) process.exit(1);
        process.stdout.write(JSON.stringify(claim));
    ' "$TASK_ID" "$BRANCH" "$BOUND_RUN" "$BOUND_OWNER" "$BOUND_CLAIM" <<< "$TASK_SNAPSHOT") || {
        echo "coding_managed_binding_lost" >&2
        exit 1
    }
}
recover_pr_context() {
    local attempt prior code
    for attempt in 1 2 3; do
        if PR_CONTEXT=$(managed_pr_context); then return 0; else code=$?; fi
        if [[ "$code" != 75 || -z "$BOUND_RUN" || "$attempt" == 3 ]]; then break; fi
        prior=$(jq -cS '.result.ship_candidate' <<< "$TASK_SNAPSHOT")
        sleep "$attempt"
        TASK_SNAPSHOT=$(read_task || true)
        finish_verified_task
        require_runner_binding
        [[ "$(jq -cS '.result.ship_candidate' <<< "$TASK_SNAPSHOT")" == "$prior" ]] || break
    done
    echo 'coding_pr_resume_unconfirmed: 原任务候选与 GitHub PR 身份无法确认' >&2
    exit 1
}
read_managed_shipping_request() {
    local output="$1" declaration
    [[ -f "$output" && ! -L "$output" ]] || return 1
    declaration=$(head -c 1025 "$output") || return 1
    [[ "${#declaration}" -le 1024 ]] || return 1
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { pathToFileURL } from "node:url";
      const { readShippingEvidence } = await import(pathToFileURL(process.argv[1]));
      if (!readShippingEvidence(JSON.parse(readFileSync(0, "utf8")))) process.exitCode = 1;
    ' "$SCRIPT_DIR/../../src/lib/coding-pathway-completion.js" <<< "$TASK_SNAPSHOT" || return 1
    jq -ces --arg id "$TASK_ID" --arg branch "$BRANCH" \
        --arg run "${SHIPPING_RUN_ROOT##*/}" --arg base "$SHIPPING_BASE" \
        --arg repo "$SHIPPING_REPO" --arg base_ref "$SHIPPING_BASE_REF" --argjson task "$TASK_SNAPSHOT" '
        select(length == 1) | .[0] | . as $request |
        $task.result.ship_candidate as $candidate |
        select((keys | join(",")) == "action,base,head,pr,repo,run_id,task_id"
          and .action == "request_merge" and .task_id == $id and .run_id == $run and .base == $base
          and .repo == $repo and .repo == $candidate.repo
          and .pr == $candidate.pr_number and .head == $candidate.head_sha
          and $task.id == $id and $task.status == "in_progress"
          and $task.payload.current_run_id == $run and $task.payload.branch == $branch
          and $task.payload.base_sha == $base
          and ($task.payload.base_ref == $base_ref
            or ($repo == "perfectuser21/zenithjoy-workspace" and $task.payload.base_ref == null))
          and $candidate.task_id == $id and $candidate.actor == $task.claimed_by
          and $candidate.pr_state == "OPEN" and $candidate.merged == false)
        | $request' <<< "$declaration" 2>/dev/null
}
record_managed_shipping() {
    local turn="$1" output="$2" declaration state step
    declaration=$(read_managed_shipping_request "$output") || return 0
    state=$(managed_pr_context OPEN state) && [[ "$state" == OPEN ]] || return 0
    (umask 077; printf '%s\n' "$declaration" > "$turn/approved.json") || return 1
    mv -f "$turn/approved.json" "$SHIPPING_RUN_ROOT/shipping-request.json" || return 1
    for ((step=0; step<120; step++)); do
        sleep 5
        TASK_SNAPSHOT=$(read_task || true)
        [[ -n "$TASK_SNAPSHOT" ]] || break
        if ! read_managed_shipping_request "$output" >/dev/null; then break; fi
        (require_runner_binding) || break
        if state=$(managed_pr_context "" state) && [[ "$state" == MERGED || "$state" == CLOSED ]]; then
            rm -f "$SHIPPING_RUN_ROOT/shipping-request.json"
            TASK_SNAPSHOT=$(read_task || true)
            return
        fi
    done
    rm -f "$SHIPPING_RUN_ROOT/shipping-request.json"
}
f1_scope_permission_override() {
    node -e '
      const fs = require("node:fs"), path = require("node:path"), {execFileSync} = require("node:child_process");
      const task = JSON.parse(fs.readFileSync(0,"utf8")), payload = task.payload ?? {}, scope = payload.director_coding_scope;
      if (scope?.domain_version == null) {
        if (scope && scope.status !== "serial") throw Error("serial_scope_invalid");
        const repo = fs.realpathSync(process.argv[1]), args = JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
        const raw = args.find(value => typeof value === "string" && value.startsWith("permissions="));
        if (!raw || !raw.includes("\"extends\"=\":workspace\"") || !raw.includes("\"network\"={\"enabled\"=true}")) throw Error("policy_invalid");
        const entries = [...raw.matchAll(/("(?:\\\\.|[^"\\\\])*")="(read|write|deny)"/g)];
        const access = Object.fromEntries(entries.map(entry => [JSON.parse(entry[1]), entry[2]]));
        const root = fs.realpathSync(process.env.WORKTREE_BASE);
        if (access[repo] !== "write" || access[root] !== "write" || !repo.startsWith(root + path.sep)) throw Error("worktree_policy_invalid");
        if (Object.entries(access).some(([key,mode]) => mode === "write" && key !== repo && key !== root)) throw Error("unexpected_write_root");
        const common = fs.realpathSync(path.resolve(repo,execFileSync("git", ["-C",repo,"rev-parse","--git-common-dir"], {encoding:"utf8"}).trim()));
        if (!common.startsWith(root + path.sep) || !common.endsWith(path.sep + "source" + path.sep + ".git")) throw Error("gitdir_invalid");
        if (Object.entries(access).some(([key,mode]) => mode === "deny" && (common === key || common.startsWith(key + path.sep) || key.startsWith(common + path.sep)))) throw Error("scope_private_overlap");
        const temp = path.join(root,".scope-tmp");
        if (Object.entries(access).some(([key,mode]) => mode === "deny" && (temp === key || temp.startsWith(key + path.sep) || key.startsWith(temp + path.sep)))) throw Error("scope_private_overlap");
        try { fs.mkdirSync(temp,{mode:0o700}); } catch (error) { if (error.code !== "EEXIST") throw error; }
        if (!fs.lstatSync(temp).isDirectory() || fs.realpathSync(temp) !== temp) throw Error("temp_invalid");
        access[root] = "read";
        access[temp] = "write";
        access[common] = "write";
        const admin = fs.realpathSync(execFileSync("git", ["-C",repo,"rev-parse","--absolute-git-dir"], {encoding:"utf8"}).trim());
        if (!admin.startsWith(path.join(common,"worktrees") + path.sep)) throw Error("git_worktree_invalid");
        access[admin] = "write";
        for (const parent of [repo,root]) for (const name of [".git", ".agents", ".codex"]) {
          const target = path.join(parent,name);
          if (target !== common && !Object.hasOwn(access,target)) access[target] = "read";
        }
        const toml = value => typeof value === "object" && value !== null && !Array.isArray(value)
          ? `{${Object.entries(value).map(([key,entry]) => `${JSON.stringify(key)}=${toml(entry)}`).join(",")}}` : JSON.stringify(value);
        process.stdout.write(`permissions=${toml({commander_activity:{extends:":read-only",filesystem:access,network:{enabled:true}}})}`);
        process.exit(0);
      }
      const domains = {
        ci: {exact_paths:["scripts/ci/run-basic-check.mjs"],path_prefixes:["scripts/ci/"]},
        ci_tests: {exact_paths:["scripts/ci/__tests__/basic-workflow.test.mjs","scripts/ci/__tests__/basic-concurrency.test.mjs"],path_prefixes:["scripts/ci/__tests__/director-ci/"]},
        worktree_tests: {exact_paths:["scripts/dev/__tests__/accepted-worktree.test.mjs","scripts/dev/__tests__/janitor-daily.test.mjs","scripts/dev/hooks/__tests__/worktree-manage-scan-main-guard.test.sh"],path_prefixes:["scripts/dev/__tests__/worktree/"]},
        worktree: {exact_paths:["scripts/ops/cecelia-worktrees.sh","scripts/dev/__tests__/accepted-worktree.test.mjs","scripts/dev/__tests__/janitor-daily.test.mjs","scripts/dev/hooks/__tests__/worktree-manage-scan-main-guard.test.sh"],path_prefixes:["scripts/dev/worktree/","scripts/ops/__tests__/cecelia-worktrees/","scripts/dev/__tests__/worktree/"]},
      };
      const rule = domains[scope.domain];
      if (!rule || scope.domain_version !== 1 || scope.resolver !== "director-cecelia-f1-v1" || scope.status !== "frozen"
          || task.area_id !== "bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358" || task.project_id !== "b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1"
          || payload.base_repo !== "perfectuser21/cecelia" || scope.request_id !== payload.director_request_id
          || JSON.stringify(payload.depends_on) !== "[]" || JSON.stringify(scope.exact_paths) !== JSON.stringify(rule.exact_paths)
          || JSON.stringify(scope.path_prefixes) !== JSON.stringify(rule.path_prefixes)) throw Error("scope_invalid");
      const repo = fs.realpathSync(process.argv[1]), args = JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
      const raw = args.find(value => typeof value === "string" && value.startsWith("permissions="));
      if (!raw || !raw.includes("\"extends\"=\":workspace\"") || !raw.includes("\"network\"={\"enabled\"=true}")) throw Error("policy_invalid");
      const entries = [...raw.matchAll(/("(?:\\\\.|[^"\\\\])*")="(read|write|deny)"/g)];
      const access = Object.fromEntries(entries.map(entry => [JSON.parse(entry[1]), entry[2]]));
      if (access[repo] !== "write") throw Error("repo_policy_invalid");
      const roots = Object.keys(access).filter(key => access[key] === "write" && key !== repo && repo.startsWith(key + path.sep));
      if (roots.length !== 1) throw Error("worktree_policy_invalid");
      const root = roots[0];
      if (!process.env.WORKTREE_BASE || fs.realpathSync(process.env.WORKTREE_BASE) !== root) throw Error("worktree_root_invalid");
      const gitRaw = execFileSync("git", ["-C", repo, "rev-parse", "--git-common-dir"], {encoding:"utf8"}).trim();
      const common = fs.realpathSync(path.resolve(repo,gitRaw));
      if (!common.startsWith(root + path.sep) || !common.endsWith(path.sep + "source" + path.sep + ".git")) throw Error("gitdir_invalid");
      const deny = Object.entries(access).filter(([, mode]) => mode === "deny").map(([key]) => key);
      const overlaps = (a,b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
      const add = target => { if (deny.some(item => overlaps(target,item))) throw Error("scope_private_overlap"); access[target] = "write"; };
      for (const [key, value] of Object.entries(access)) if (value === "write") access[key] = "read";
      const prepare = (relative, directory) => {
        const parts = relative.replace(/\/$/, "").split("/");
        if (parts.some(part => !part || part === "." || part === ".." || part === ".git")) throw Error("path_invalid");
        let current = repo;
        for (let i = 0; i < parts.length; i++) {
          current = path.join(current,parts[i]);
          const needDirectory = directory || i < parts.length - 1;
          if (!fs.existsSync(current)) {
            if (!needDirectory) throw Error("path_missing");
            fs.mkdirSync(current);
          }
          const info = fs.lstatSync(current);
          if (info.isSymbolicLink() || (needDirectory ? !info.isDirectory() : !info.isFile())) throw Error("path_invalid");
        }
        return current;
      };
      for (const file of rule.exact_paths) add(prepare(file,false));
      for (const prefix of rule.path_prefixes) add(prepare(prefix,true));
      const dependencies = ["node_modules/"];
      for (const parent of ["packages", "apps"]) {
        const base = path.join(repo,parent);
        if (!fs.existsSync(base) || !fs.lstatSync(base).isDirectory()) continue;
        for (const entry of fs.readdirSync(base,{withFileTypes:true})) {
          if (entry.isDirectory() && fs.existsSync(path.join(base,entry.name,"package.json"))) {
            dependencies.push(`${parent}/${entry.name}/node_modules/`);
          }
        }
      }
      for (const dir of dependencies) {
        execFileSync("git",["-C",repo,"check-ignore","--no-index","-q",dir]);
        add(prepare(dir,true));
      }
      const temp = path.join(root,".scope-tmp");
      try { fs.mkdirSync(temp,{mode:0o700}); } catch (error) { if (error.code !== "EEXIST") throw error; }
      if (!fs.lstatSync(temp).isDirectory() || fs.realpathSync(temp) !== temp) throw Error("temp_invalid");
      add(temp);
      add(common);
      for (const marker of [`.dev-lock.${payload.branch}`, `.dev-mode.${payload.branch}`]) {
        if (!/^\.dev-(?:lock|mode)\.cp-[a-zA-Z0-9._-]+$/.test(marker)) throw Error("branch_invalid");
        add(path.join(repo,marker));
      }
      const toml = value => typeof value === "object" && value !== null && !Array.isArray(value)
        ? `{${Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}=${toml(entry)}`).join(",")}}`
        : JSON.stringify(value);
      process.stdout.write(`permissions=${toml({commander_activity:{extends:":read-only",filesystem:access,network:{enabled:true}}})}`);
    ' "$PROJECT_ROOT" "$CODEX_MANAGED_ARGS_FILE" <<< "$TASK_SNAPSHOT"
}
prepare_managed_pstack_source() {
    local lock revision source destination transport
    lock="$(dirname "$DEV_SKILL_PATH")/pstack.lock.json"
    revision=$(node - "$lock" <<'NODE'
const fs = require('node:fs');
const lock = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (lock.repository !== 'cursor/plugins' || !/^[a-f0-9]{40}$/.test(lock.revision)) process.exit(1);
process.stdout.write(lock.revision);
NODE
    ) || return 1
    source="${PSTACK_UPSTREAM_LOCAL:-$HOME/.local/share/pstack-upstream-20261108}"
    if [[ ! -d "$source/.git" && -z "${PSTACK_UPSTREAM_LOCAL:-}" ]]; then
        source="$(python3 -c 'import os,pwd; print(pwd.getpwuid(os.getuid()).pw_dir)')/.local/share/pstack-upstream-20261108"
    fi
    destination="$REPO_ROOT/.pstack-home/.local/share/pstack-upstream-20261108"
    if [[ "${PSTACK_MIRROR_READY:-}" == "$revision" ]]; then
        [[ -d "$destination" && ! -L "$destination" ]] || return 1
        return 0
    fi
    [[ ! -e "$REPO_ROOT/.pstack-home" && ! -L "$REPO_ROOT/.pstack-home" ]] || return 1
    if [[ -d "$source/.git" ]]; then
        transport=file
    elif [[ -n "${PSTACK_UPSTREAM_LOCAL:-}" ]]; then
        return 1
    else
        source=https://github.com/cursor/plugins.git; transport=https
    fi
    mkdir -p -m 700 "$destination/.git" || return 1
    git -C "$destination/.git" init --bare -q || return 1
    if ! GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_ALLOW_PROTOCOL="$transport" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
        git -C "$destination" fetch --no-tags --depth=1 "$source" "$revision" >/dev/null 2>&1; then
        [[ "$transport" == file && -z "${PSTACK_UPSTREAM_LOCAL:-}" ]] || return 1
        GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_ALLOW_PROTOCOL=https GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
            git -C "$destination" fetch --no-tags --depth=1 https://github.com/cursor/plugins.git "$revision" >/dev/null 2>&1 || return 1
    fi
    local item
    for item in pstack/skills/poteto-mode/SKILL.md pstack/skills/poteto-mode/worker.md cursor-team-kit/skills/deslop/SKILL.md; do
        [[ "$(GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 git -C "$destination" cat-file -t "$revision:$item" 2>/dev/null)" == blob ]] || return 1
    done
    PSTACK_MIRROR_READY="$revision"
}
prepare_f1_scope_policy() {
    local origin scope_now scope_policy shell_path candidate cecelia_managed=false
    if [[ "$SKILL" == dev && -n "$BOUND_RUN" ]]; then
        origin=$(git -C "$PROJECT_ROOT" config --get remote.origin.url 2>/dev/null || true)
        if [[ "$origin" == 'https://github.com/perfectuser21/cecelia.git' || "$origin" == 'https://github.com/perfectuser21/cecelia' || "$origin" == 'git@github.com:perfectuser21/cecelia.git' ]]; then
            cecelia_managed=true
            if ! TASK_SNAPSHOT=$(curl -fsS --max-time 10 "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}?director_scope_run=${BOUND_RUN}"); then
                echo "coding_f1_scope_authority_unavailable" >&2
                return 1
            fi
            require_runner_binding
            scope_now=$(jq -cS --arg run "$BOUND_RUN" '
              if .director_scope_authority.run_id == $run and (.director_scope_authority | has("scope")) then .director_scope_authority.scope else error("scope unavailable") end' <<< "$TASK_SNAPSHOT") || {
                echo "coding_f1_scope_authority_unavailable" >&2; return 1;
            }
            if [[ -n "$F1_SCOPE_FIXED" && "$F1_SCOPE_FIXED" != "$scope_now" ]]; then
                echo "coding_f1_scope_changed" >&2
                return 1
            fi
            F1_SCOPE_FIXED="$scope_now"
            if [[ "$scope_now" != null && -z "${CODEX_MANAGED_ARGS_FILE:-}" ]]; then
                echo "coding_f1_scope_permission_unavailable" >&2
                return 1
            fi
        fi
    fi
    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_EXPECTED_RUN:-}" ]] &&
        ! jq -e --arg tier "${POTETO_SERVICE_TIER:-}" --arg model "$CODEX_MODEL" --arg effort "$CODEX_REASONING_EFFORT" --arg run "$BOUND_RUN" --arg managed "$cecelia_managed" '
          .payload as $p | .director_scope_authority as $a |
          if ($p | has("service_tier") or has("director_request_options")) or $a.model_selection != null or
              ($p.director_request == true and ($p | has("model") or has("reasoning_effort") or has("coding_task_type"))) then
            $managed == "true" and $a.run_id == $run and $p.model == $model and $p.reasoning_effort == $effort and
            ($p.coding_task_type | type == "string") and
            ($p.service_tier // "") == $tier and
            $a.model_selection == ({model:$model,reasoning_effort:$effort,coding_task_type:$p.coding_task_type}
              + (if $tier=="fast" then {service_tier:$tier} else {} end))
          else true end' <<< "$TASK_SNAPSHOT" >/dev/null; then
        echo "coding_managed_model_binding_unavailable" >&2
        return 1
    fi
    if [[ "$SKILL" == dev ]] && jq -e '.payload.director_coding_scope.domain_version != null' <<< "$TASK_SNAPSHOT" >/dev/null 2>&1; then
        if [[ -z "$BOUND_RUN" || -z "${CODEX_MANAGED_ARGS_FILE:-}" || "$F1_SCOPE_FIXED" == "" || "$F1_SCOPE_FIXED" == null ]]; then
            echo "coding_f1_scope_permission_unavailable" >&2
            return 1
        fi
    fi
    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && "$SKILL" == dev ]]; then
        scope_policy=''
        if [[ "$cecelia_managed" == true ]] || jq -e '.payload.director_coding_scope.domain_version != null' <<< "$TASK_SNAPSHOT" >/dev/null 2>&1; then
            if ! scope_policy=$(f1_scope_permission_override); then
                echo "coding_f1_scope_permission_unavailable" >&2
                return 1
            fi
        fi
        if [[ "$cecelia_managed" == true ]]; then
            export TMPDIR="${WORKTREE_BASE%/}/.scope-tmp"
            if [[ ! -d "$TMPDIR" ]]; then mkdir -m 700 "$TMPDIR" || return 1; fi
            [[ ! -L "$TMPDIR" && "$(cd "$TMPDIR" && pwd -P)" == "$TMPDIR" ]] || return 1
            prepare_managed_pstack_source || { echo "coding_pstack_source_unavailable" >&2; return 1; }
            prepare_managed_skill_mirror || { echo "coding_skill_mirror_unavailable" >&2; return 1; }
            DEV_SKILL_PATH="${WORKTREE_BASE%/}/.managed-skills/.claude/skills/dev/SKILL.md"
            shell_path=''
            for candidate in /opt/homebrew/bin/bash /usr/local/bin/bash /usr/bin/bash /bin/bash; do
                if [[ -x "$candidate" ]] && "$candidate" -c '(( BASH_VERSINFO[0] >= 4 ))'; then shell_path="$candidate"; break; fi
            done
            [[ -n "$shell_path" ]] || return 1
            export SHELL="$shell_path" PSTACK_HOME="$REPO_ROOT/.pstack-home"
            CODEX_TURN_ARGS+=(-c "shell_environment_policy.set.TMPDIR=$(node -p 'JSON.stringify(process.argv[1])' "$TMPDIR")"
                -c "shell_environment_policy.set.PATH=$(node -p 'JSON.stringify(process.argv[1])' "$(dirname "$shell_path"):$PATH")"
                -c "shell_environment_policy.set.SHELL=$(node -p 'JSON.stringify(process.argv[1])' "$SHELL")"
                -c "shell_environment_policy.set.PSTACK_HOME=$(node -p 'JSON.stringify(process.argv[1])' "$PSTACK_HOME")")
        fi
        [[ -z "$scope_policy" ]] || CODEX_TURN_ARGS+=(-c "$scope_policy")
    fi
}

coding_task_scope_context() {
        if [[ -n "$BOUND_RUN" ]] && jq -e '.payload.base_repo == "perfectuser21/cecelia" or .payload.base_repo == "https://github.com/perfectuser21/cecelia"' <<< "$TASK_SNAPSHOT" >/dev/null 2>&1; then
            echo '固定原稿镜像只读，使用 PATH 中的新版 bash，外层系统 /bin/bash 不使用 heredoc。使用 HOME="$PSTACK_HOME" bash <dev目录>/scripts/read-poteto-play.sh 读取固定模式和剧本；仅此命令更换 HOME，Git 与 PR 命令沿用原 HOME。'
            echo '/deslop 原稿位于 cursor-team-kit/skills/deslop/SKILL.md；使用 GIT_NO_LAZY_FETCH=1 git -C "$PSTACK_HOME/.local/share/pstack-upstream-20261108" show "<固定版本>:cursor-team-kit/skills/deslop/SKILL.md"。'
            local project route
            if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] && project=$(jq -er 'select(.payload.director_request == true) | .project_id | strings | select(test("^[a-f0-9-]{36}$"))' <<< "$TASK_SNAPSHOT"); then
                printf '调查同项目退出时只读 GET $BRAIN_API_URL/api/brain/tasks/<被查任务ID>?director_project=%s 的 managed_coding_exit。不得索取或转传内部密钥。gh 报错记录 TLS 或 HTTP 类别，勿仅凭 auth status 判断令牌失效。\n' "$project"
                echo '仅使用 Codex 按原剧本独立核验，禁止回退到 Cursor，缺少受信独验记录即报告，禁止代签或递归派单。观察不能替代验收、交接或授予合并权限。'
                printf '执行权 unconfirmed 立即停写，按 5、10、20 秒间隔最多 3 次只读 GET $BRAIN_API_URL/api/brain/tasks/%s，仅读回原单，确认 managed_delivery.execution_authority 恢复 observed_running，run_id、claimer、claim_epoch 与原值完全相同，任务仍在执行、租约及冻结范围仍有效、无停止或冲突时，才可在原授权内继续。明确失权或身份变化立即停止，复核仍不明则停写报告。\n' "$TASK_ID"
                if [[ "${MANAGED_CECELIA_RESUME:-}" != true ]] && jq -e '.status == "in_progress" and .result.ship_candidate == null' <<< "$TASK_SNAPSHOT" >/dev/null; then
                    route="/api/brain/tasks/$TASK_ID/managed-pr-observation?run_id=$BOUND_RUN"
                    printf '受管 Director 原单首次登记候选需要 ship_candidate。登记 PLAY 并开 PR 后，在写入 pr_url 前 GET $BRAIN_API_URL%s，保存原始响应至 TMPDIR 内独立文件。\n' "$route"
                    echo '先核对服务端 OPEN 观察与原单、运行、claimed_by、仓库、分支、基线、PR 和本地 HEAD 一致，git status --porcelain 为空且执行权仍有效。缺证、越域或冲突即停。'
                    echo '仅在尚无候选时用以下 jq 过滤器生成原单 PATCH 请求体并读回确认。--arg path 传原件绝对路径，--arg sha 传原件 SHA256。观察不授予写域、恢复、重派或合并权限，不得代签。按原剧本另行独立核验，凭实证补齐验收项、终态和交接。'
                    printf '{result:{ship_candidate:{schema_version:1,stage:"candidate",task_id,current_run_id:.run_id,actor,repo,branch,pr_number,pr_url,head_sha,pr_state,merged:false,recorded_at:(now|todateiso8601),facts:["Brain 核验开放 PR"],evidence:[{path:$path,sha256:$sha,command:"GET %s",result:"OBSERVED"}],dod_evidence:{}}}}\n' "$route"
                fi
            fi
        fi
        if jq -e '.payload.director_coding_scope.domain_version == 1' <<< "$TASK_SNAPSHOT" >/dev/null 2>&1; then
            echo '本单使用服务端冻结的受限写域。只可变更下列精确文件或目录内的文件；公共版本声明不在本单写域。若任务需要域外变更，停止并报告范围不足。'
            echo '专属新增测试目录只允许 .test.mjs 文件，必需 CI 会递归收集；其他写入会被拒绝。'
            echo '依赖安装只允许写各工作区的 node_modules；如需 npm ci，请将 npm_config_cache 和 npm_config_logs_dir 指向当前仓库 node_modules 下的缓存目录，并使用 --ignore-scripts。'
            if [[ $(jq -r '.payload.director_coding_scope.domain' <<< "$TASK_SNAPSHOT") == worktree_tests ]]; then
                echo '受管 Mac 沙箱限制系统 ps；开关验证可在隔离夹具中使用 scripts/dev/__tests__/fixtures/scoped-process-fixture.mjs 的 useIsolatedProcessSnapshot，真实进程保护仍由必需 CI 验证。'
            fi
            jq -r '.payload.director_coding_scope | (.exact_paths[] | "文件: " + .), (.path_prefixes[] | "目录: " + .)' <<< "$TASK_SNAPSHOT"
        fi
        echo '原请求明确允许无剩余问题时无改动，且调查已有证据时，可向原单 result 写 coding_no_change_proposal：schema_version=pstack-no-change-proposal/v1、task_id=原单 id、run_id=当前运行、actor=原 claimed_by、base_sha=原固定基线、verdict=review_requested、evidence=调查证据摘要。该提议仅交独立验收，不能自行结单；完成提议后正常结束本轮。'
}
