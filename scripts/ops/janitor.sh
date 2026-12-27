#!/usr/bin/env bash
# =============================================================================
# Janitor（小扫）- 系统清扫员（Cecelia DevOps 版 v5.0）
# 两种模式：
#   daily    - 磁盘清理（每天 4am）
#   frequent - 僵尸/孤儿进程清理（每 15 分钟）
#
# v5.0 变更（janitor-devops-homecoming，task 61f7a4dd）：
#   - 从 zenithjoy-skills 迁入 cecelia scripts/ops/janitor.sh
#   - 步骤8：内联孤儿分支清理（外部 gc 脚本调用已移除，改为直接 git branch -d）
#   - 步骤9：扫描 ~/worktrees/{cecelia,zenithjoy}，Guard A 三查
#   - FAIL 显式化：N>0 但 M=0 时记 FAILED_STEPS，退出码非零
#   - Brain 告警 description 非空且含磁盘水位
#   - 水位台账：~/logs/janitor-ledger.csv 每次追加一行
#   - --dry-run 模式：只检测不清理，退出码 0
#   - 支持 DISK_PCT / BRAIN_URL / KALLOC_KB / KALLOC_HOUR 环境变量注入（测试用）
#
# v5.1 变更（2026-09-18，kalloc 内核泄漏事故后补，决策 64d38870）：
#   - 修复 Brain 告警 task_type="alert" 非法枚举（CHECK constraint 拒绝，被
#     2>/dev/null 吞掉，CPU/孤儿分支/磁盘三处告警从写下起就静默失效），
#     改为合法值 harness_intervention
#   - frequent 模式新增 check_kalloc_guard：kalloc.1024 内核内存泄漏三档检测
#     （WARN/ALERT/CRITICAL），复用同一条 Brain 告警通道，不新建独立监控权威
# =============================================================================

MODE="daily"
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --mode=*) MODE="${arg#*=}" ;;
    --mode)   _next_is_mode=1 ;;
    --dry-run) DRY_RUN=true ;;
    *)
      if [ "${_next_is_mode:-0}" = "1" ]; then
        MODE="$arg"
        _next_is_mode=0
      fi
      ;;
  esac
done

# cron 默认 PATH 只有 /usr/bin:/bin，找不到装在 /opt/homebrew/bin 的 npm/brew/docker
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

# 生产经 ~/bin/janitor.sh 软链调用时 $0 是链接自身路径，dirname 反推会落到 $HOME
# 而非仓库根（2026-08-10 实证：步骤8因此静默跳过）。先穿透软链再反推。
# 先例：packages/brain/scripts/cecelia-run.sh:417（同构 bug 的生产验证修法）。
SCRIPT_PATH="$0"
[[ -L "$SCRIPT_PATH" ]] && SCRIPT_PATH="$(readlink -f "$SCRIPT_PATH" 2>/dev/null || echo "$SCRIPT_PATH")"
CECELIA_REPO="$(cd "$(dirname "$SCRIPT_PATH")/../.." && pwd)"
source "$(dirname "$SCRIPT_PATH")/janitor-effects.sh" || exit 1
BRAIN_URL="${BRAIN_URL:-http://localhost:5221}"
TOTAL_STEPS=10
# 磁盘用量查数据卷；APFS 下 / 是只读系统卷 firmlink，数据在 /System/Volumes/Data
DISK_VOL="${DISK_VOL:-/System/Volumes/Data}"
# 如 DISK_VOL 不存在（非 macOS），退化到 /
[ -d "$DISK_VOL" ] || DISK_VOL="/"

FAILED_STEPS=""

# dry-run 日志前缀
if $DRY_RUN; then
  DRY_TAG="[DRY-RUN] "
else
  DRY_TAG=""
fi

# ─────────────────────────────────────────────
# 常驻服务豁免（唯一判据，两个 kill 函数共用）
#
# 2026-09-21 P0（task 0db9167a）：OpenClaw 前一天迁到 MMV 后，网关被当孤儿
# node 进程每 15 分钟杀一次。实测每轮杀 6 个、每个存活 868-910 秒，杀完重生
# 形成自维持循环（网关 + service-child-relay + zenithjoy-releases×2 +
# douyin-proxy + preview-agent），任何超过 15 分钟的 OpenClaw 任务永远完不成：
# 当天跑过的 6 条业务 cron 全失败，5 条死因都是
# "cron: job interrupted by gateway restart"。
#
# 原豁免只认一条字面量路径，新迁来的服务不在名单里。这是同一形状第三次
# （2026-08-10 ops 测试零执行、2026-09-07 credentials 子目录漏跑），所以这次
# 主判据改成**自维护**的：launchd 托管的进程一律豁免，不再依赖人记得改名单。
# 白名单只留给 launchd 不直接托管（由 keepalive 守护拉起）的那几个。
# ─────────────────────────────────────────────

# launchd 托管的 PID 集合。每次运行只查一次（frequent 模式要对几十个 pid 判定）。
# JANITOR_LAUNCHD_PIDS 是测试注入接缝，生产不设。
_LAUNCHD_PIDS_CACHE=""
launchd_managed_pids() {
  if [ -n "${JANITOR_LAUNCHD_PIDS:-}" ]; then
    printf '%s\n' "$JANITOR_LAUNCHD_PIDS"
    return 0
  fi
  if [ -z "$_LAUNCHD_PIDS_CACHE" ]; then
    # list只覆盖当前用户域；system LaunchDaemon另读服务表。
    # 任一域查询失败时，未知归属不能等同于“没有托管服务”。
    local user_services system_services
    if ! user_services=$(launchctl list 2>/dev/null) ||
       ! system_services=$(launchctl print system 2>/dev/null); then
      printf '%s\n' '[janitor] 无法确认launchd托管PID，保留本轮未知归属进程' >&2
      return 1
    fi
    # 只输出services表内的正PID，不把domain元数据/端点编号误当服务。
    _LAUNCHD_PIDS_CACHE=$({
      printf '%s\n' "$user_services" | awk '$1 ~ /^[1-9][0-9]*$/ {print $1}'
      printf '%s\n' "$system_services" | awk '
        /^[[:space:]]*services = \{/ { inside=1; next }
        inside && /^[[:space:]]*\}/ { inside=0 }
        inside && NF==3 && $1 ~ /^[1-9][0-9]*$/ { print $1 }
      '
    } | sort -un)
  fi
  printf '%s\n' "$_LAUNCHD_PIDS_CACHE"
}

# 取父进程 PID。JANITOR_PPID_MAP（形如 "47168:42594 42594:1"）是测试注入接缝。
_ppid_of() {
  if [ -n "${JANITOR_PPID_MAP:-}" ]; then
    printf '%s\n' "${JANITOR_PPID_MAP}" | tr ' ' '\n' \
      | awk -F: -v p="$1" '$1==p {print $2; exit}'
    return 0
  fi
  ps -o ppid= -p "$1" 2>/dev/null | tr -d ' '
}

# 返回 0 = 豁免（不许杀）；返回 1 = 可继续走孤儿判定
is_exempt_resident_service() {
  local pid="${1:-}" cmd="${2:-}"

  # A. 显式白名单：launchd 不直接托管、但确属常驻件的
  #    （路径写到 current/ 这一层，避免 *zenithjoy-releases* 裸匹配误豁免备份目录）
  case "$cmd" in
    *"/usr/local/libexec/cecelia/"*) return 0 ;;
    *"/zenithjoy-releases/current/"*) return 0 ;;
  esac

  # B. launchd 托管一律豁免（自维护：以后新增常驻服务不必再改本名单）
  #    grep -x 精确整行匹配，防 1203 被 12037 子串命中
  [ -z "$pid" ] && return 1
  local managed_pids
  if ! managed_pids=$(launchd_managed_pids); then
    return 0
  fi
  if printf '%s\n' "$managed_pids" | grep -qx -- "$pid"; then
    return 0
  fi

  # C. 祖先链上有 launchd 托管的服务 → 它是该服务的一部分，同样豁免。
  #    首刀漏了这条：openclaw 网关的 service-child-relay 的 PPID 是网关，自己
  #    既不在 launchctl list 也不在白名单，部署后拿真实 PID 实测仍判「会被杀」，
  #    而子进程被杀一样会打断长任务。深度上限 8 防环状/异常父链把函数挂死。
  local cur="$pid" depth=0
  while [ "$depth" -lt 8 ]; do
    cur=$(_ppid_of "$cur")
    { [ -z "$cur" ] || [ "$cur" = "0" ] || [ "$cur" = "1" ]; } && break
    if printf '%s\n' "$managed_pids" | grep -qx -- "$cur"; then
      return 0
    fi
    depth=$((depth + 1))
  done

  return 1
}

# ─────────────────────────────────────────────
# frequent 模式：清理孤儿/僵尸进程 + 资源压力响应
# ─────────────────────────────────────────────
if [ "$MODE" = "frequent" ]; then
  THRESHOLD_SEC=600          # 正常阈值：10 分钟
  MEM_HIGH_THRESHOLD_SEC=300 # 内存高压阈值：5 分钟
  CPU_ALERT_THRESHOLD=85     # CPU 高压告警触发点（%）
  MEM_HIGH_WATERMARK=90      # 内存高压水位（%）
  KILLED=0

  # ── 检测当前资源压力 ──────────────────────────────
  _get_mem_usage_pct() {
    local total pagesize pages_free pages_spec free_bytes
    total=$(sysctl -n hw.memsize 2>/dev/null || echo "0")
    pagesize=$(sysctl -n hw.pagesize 2>/dev/null || echo "4096")
    pages_free=$(vm_stat 2>/dev/null | awk '/Pages free/{gsub(/\./,"",$3); print $3+0}')
    pages_spec=$(vm_stat 2>/dev/null | awk '/Pages speculative/{gsub(/\./,"",$3); print $3+0}')
    pages_free=${pages_free:-0}
    pages_spec=${pages_spec:-0}
    free_bytes=$(( (pages_free + pages_spec) * pagesize ))
    if [ "$total" -gt 0 ]; then
      echo $(( (total - free_bytes) * 100 / total ))
    else
      echo 0
    fi
  }

  _get_cpu_usage_pct() {
    local load cores
    load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{gsub(/[{}]/,"",$2); print $2}')
    cores=$(sysctl -n hw.logicalcpu 2>/dev/null || echo "1")
    [ -z "$load" ] || [ "$cores" -eq 0 ] && echo 0 && return
    awk "BEGIN{pct=$load/$cores*100; if(pct>100)pct=100; printf \"%d\", pct}"
  }

  MEM_PCT=$(_get_mem_usage_pct)
  CPU_PCT=$(_get_cpu_usage_pct)

  # 内存高压：降低清理阈值
  ACTIVE_THRESHOLD=$THRESHOLD_SEC
  if [ "$MEM_PCT" -ge "$MEM_HIGH_WATERMARK" ] 2>/dev/null; then
    ACTIVE_THRESHOLD=$MEM_HIGH_THRESHOLD_SEC
    echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] 内存高压 ${MEM_PCT}%，清理阈值降至 ${MEM_HIGH_THRESHOLD_SEC}s"
  fi

  # CPU 高压：上报 Brain 告警
  # ⚠️ title 里不得嵌 ${CPU_PCT}%：Brain 建单 API 本身按 title 去重（命中时返回
  # deduplicated:true 并累加 payload.recurrence_requests），把每格都在变的数值写进
  # title 等于每个百分点造一条新单——实测已积出 ~15 条 CPU 垃圾单（88%~100%）。
  # 精确百分比放 description。抽成函数是为了能被 __tests__ 提取做行为级断言。
  check_cpu_pressure_alert() {
    [ "$CPU_PCT" -ge "$CPU_ALERT_THRESHOLD" ] 2>/dev/null || return 0
    janitor_observe_only "CPU 高压 ${CPU_PCT}%，仅观察告警" && return 0
    echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] CPU 高压 ${CPU_PCT}%，上报 Brain 告警..."
    curl -s --max-time 5 -X POST "${BRAIN_URL}/api/brain/tasks" \
      -H "Content-Type: application/json" \
      -d "{\"title\":\"⚠️ CPU 高压告警（Janitor 检测）\",\"priority\":\"P1\",\"task_type\":\"exploratory\",\"status\":\"blocked\",\"blocked_reason\":\"human_intervention_required\",\"mutation_intent\":\"none\",\"payload\":{\"alert\":true,\"event\":\"janitor\",\"manual_only\":true},\"domain\":\"operations\",\"description\":\"CPU ${CPU_PCT}% 超过 ${CPU_ALERT_THRESHOLD}% 阈值，请检查是否有失控进程。\"}" \
      2>/dev/null || true
  }

  check_cpu_pressure_alert

  # 内核 kalloc.1024 泄漏哨兵（2026-09-18 事故补：mmv 本机 kalloc.1024 从几 MB
  # 涨到 12.7GB 占满 wired 内存，kernel_task 91% CPU 致机器卡死，zprint -g 触发
  # zone GC 回收不掉（证实真泄漏非缓存），只能重启回收。Apple Silicon+SIP enabled，
  # 无法远程开 zlog1 boot-arg 做函数级泄漏追踪定位元凶（需进 Recovery Mode），
  # 故做不到点名元凶，只能早发现早处理：WARN(3G仅日志)/ALERT(5G Brain告警)/
  # CRITICAL(7G，凌晨3-5点安全时段内自动重启止损)。用户拍板：复用 janitor 既有
  # 2026-09-24 重新标定（决策 d71efe6b）：原 4/8/11G 是 9-18 事故时按当时内存余量
  # 定的；09-24 实测 kalloc 才 5.50G 未达 8G 告警线，机器已空闲 188M / swap 3977M /
  # load 5.3 / 自记「内存高压 99%」——余量被其余占用吃掉，告警线落在「快死了」而非
  # 「开始疼」。增长 +0.75G/天（/tmp/janitor-frequent.log 138 样本实测），
  # 自动重启节奏由约 14 天变约 9 天。
  # 清扫+告警机制，不新建独立 launchd 哨兵（决策 64d38870）。
  # KALLOC_KB / KALLOC_HOUR 允许环境变量注入（测试用，同 DISK_PCT 约定）。
  # 阈值与安全时段亦可用 KALLOC_*_GB / KALLOC_SAFE_* 覆盖（搬机器/换时区改 env 不改码）。
  check_kalloc_guard() {
    # ⚠️ 阈值与时段常量必须定义在【函数体内】，勿挪到函数外。本脚本全文无 set -u：
    # 一旦此处引用不到（漏改/打错名/函数被挪走），$((KALLOC_CRITICAL_GB*1024*1024))
    # 会静默取 0，[ "$kb" -ge 0 ] 恒真 → 任何微小 kalloc 都判 CRITICAL，配合 cron
    # 每 15 分钟一跑即无限重启生产机。2026-09-25 已实测复现该行为。
    local KALLOC_WARN_GB="${KALLOC_WARN_GB:-3}"
    local KALLOC_ALERT_GB="${KALLOC_ALERT_GB:-5}"
    local KALLOC_CRITICAL_GB="${KALLOC_CRITICAL_GB:-7}"
    # 安全时段按【人所在时区】判，不按机器环境时区。本机 /etc/localtime 指向
    # America/Los_Angeles（systemsetup 显示的 Asia/Shanghai 是未生效的偏好），cron 无 TZ
    # 即回落它——原来的裸 date +%H 使「凌晨 3-5 点」实际落在北京 18:00-20:00，
    # 会在傍晚重启生产机。2026-09-25 实测确认，决策 c70beb74。
    local KALLOC_SAFE_TZ="${KALLOC_SAFE_TZ:-Asia/Shanghai}"
    local KALLOC_SAFE_HOUR_START="${KALLOC_SAFE_HOUR_START:-3}"
    local KALLOC_SAFE_HOUR_END="${KALLOC_SAFE_HOUR_END:-5}"
    local kb gb hour t

    # fail-closed：阈值必须是纯数字，否则什么都不判（挡住上面那颗"静默取 0"的雷）
    for t in "${KALLOC_WARN_GB}" "${KALLOC_ALERT_GB}" "${KALLOC_CRITICAL_GB}"; do
      case "${t}" in
        ''|*[!0-9]*)
          echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc 哨兵阈值常量非法（WARN=${KALLOC_WARN_GB} ALERT=${KALLOC_ALERT_GB} CRITICAL=${KALLOC_CRITICAL_GB}），不做任何判断"
          return 0 ;;
      esac
    done

    if [ -n "${KALLOC_KB:-}" ]; then
      kb="$KALLOC_KB"
    else
      kb=$(sudo -n zprint 2>/dev/null | awk '$1=="data.kalloc.1024"{gsub(/K$/,"",$3); print $3}')
    fi
    [ -z "${kb:-}" ] && return 0

    gb=$(awk -v k="$kb" 'BEGIN{printf "%.2f", k/1048576}')

    # ⚠️ 以下四处 title 一律不嵌 ${gb} 这类每格都在变的数值，只放"${N}G 档"粗桶：
    # Brain 建单 API 按 title 去重（命中返回 deduplicated:true + 累加
    # payload.recurrence_requests），数值进 title 即每 0.01G 造一条新单——实测已积出
    # ~81 条 kalloc 垃圾单（5.56GB→6.36GB）。精确值放 description。
    if [ "$kb" -ge $((KALLOC_CRITICAL_GB*1024*1024)) ] 2>/dev/null; then
      hour="${KALLOC_HOUR:-$(TZ="${KALLOC_SAFE_TZ}" date +%H)}"
      # 时区名拼错 / zoneinfo 缺失时 date 不会报错：macOS 静默回落 UTC，glibc 则把
      # 非法串当 POSIX TZ 规格解析（两者 exit 都是 0）——不校验则安全时段悄悄变成
      # UTC 3-5 = 北京 11:00-13:00，正好工作时间。fail-closed：只告警不重启。
      # 判据必须跨平台：不能拿 `date +%Z` 是否等于 UTC 来判（那只在 macOS 成立，
      # 2026-09-25 CI 实测 glibc 下回显原串，该判据整条失效），直接查 zoneinfo 条目。
      local tzdir="${TZDIR:-/usr/share/zoneinfo}"
      if [ -z "${KALLOC_HOUR:-}" ] && [ "${KALLOC_SAFE_TZ}" != "UTC" ] \
         && [ ! -f "${tzdir}/${KALLOC_SAFE_TZ}" ]; then
        echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc.1024 危险 ${gb}GB，但时区 ${KALLOC_SAFE_TZ} 不可用（${tzdir} 下查无此条目），fail-closed 不自动重启"
        janitor_observe_only "kalloc.1024 时区不可用，仅观察告警" && return 0
        curl -s --max-time 5 -X POST "${BRAIN_URL}/api/brain/tasks" -H "Content-Type: application/json" \
          -d "{\"title\":\"🔴 kalloc.1024 危险（${KALLOC_CRITICAL_GB}G 档，安全时段时区不可用）（Janitor检测）\",\"priority\":\"P0\",\"task_type\":\"exploratory\",\"status\":\"blocked\",\"blocked_reason\":\"human_intervention_required\",\"mutation_intent\":\"none\",\"payload\":{\"alert\":true,\"event\":\"janitor\",\"manual_only\":true},\"domain\":\"operations\",\"description\":\"内核内存 ${gb}GB 已超危险阈值 ${KALLOC_CRITICAL_GB}GB，但安全时段时区 ${KALLOC_SAFE_TZ} 在 ${tzdir} 下查无条目，已 fail-closed 不自动重启，请人工重启并修 KALLOC_SAFE_TZ。\"}" \
          2>/dev/null || true
        return 0
      fi
      # 勿删 10#：前导零会被 bash 按八进制解析，08/09 点会命中同一颗雷（见 etime_to_secs 教训）
      if [ "$((10#$hour))" -ge "${KALLOC_SAFE_HOUR_START}" ] 2>/dev/null \
         && [ "$((10#$hour))" -lt "${KALLOC_SAFE_HOUR_END}" ] 2>/dev/null; then
        # 重启不可逆，两道闸都在【代码里】而不在测试文件里：
        # ① --dry-run：原来 DRY_RUN 只在 daily 分支生效，跑 `--mode frequent --dry-run`
        #    会真重启，而文件头注释写着"只检测不清理"。
        # ② JANITOR_NO_REBOOT：给测试/排障用；即使将来重启改成 command sudo /
        #    绝对路径 / osascript 等绕过测试 mock 的写法，这道闸仍拦得住。
        if ${DRY_RUN:-false}; then
          echo "${DRY_TAG:-[DRY-RUN] }$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc.1024 危险 ${gb}GB，本应在安全时段自动重启，DRY-RUN 已跳过"
          return 0
        fi
        if [ "${JANITOR_NO_REBOOT:-0}" = "1" ]; then
          echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc.1024 危险 ${gb}GB，安全时段内但 JANITOR_NO_REBOOT=1 已拦住自动重启"
          return 0
        fi
        echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc.1024 危险 ${gb}GB，安全时段内自动重启止损"
        curl -s --max-time 5 -X POST "${BRAIN_URL}/api/brain/tasks" -H "Content-Type: application/json" \
          -d "{\"title\":\"🚨 kalloc.1024 触发自动重启（${KALLOC_CRITICAL_GB}G 档）（Janitor检测）\",\"priority\":\"P0\",\"task_type\":\"exploratory\",\"status\":\"blocked\",\"blocked_reason\":\"human_intervention_required\",\"mutation_intent\":\"none\",\"payload\":{\"alert\":true,\"event\":\"janitor\",\"manual_only\":true},\"domain\":\"operations\",\"description\":\"内核内存 ${gb}GB 达危险阈值 ${KALLOC_CRITICAL_GB}GB，${KALLOC_SAFE_TZ} ${KALLOC_SAFE_HOUR_START}-${KALLOC_SAFE_HOUR_END} 点安全时段内自动重启止损，历史峰值12.7GB曾致机器卡死。\"}" \
          2>/dev/null || true
        sleep 30
        sudo -n shutdown -r now 2>/dev/null
      else
        echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc.1024 危险 ${gb}GB，非安全时段仅告警"
        janitor_observe_only "kalloc.1024 非安全时段，仅观察告警" && return 0
        curl -s --max-time 5 -X POST "${BRAIN_URL}/api/brain/tasks" -H "Content-Type: application/json" \
          -d "{\"title\":\"🔴 kalloc.1024 危险（${KALLOC_CRITICAL_GB}G 档）（Janitor检测）\",\"priority\":\"P0\",\"task_type\":\"exploratory\",\"status\":\"blocked\",\"blocked_reason\":\"human_intervention_required\",\"mutation_intent\":\"none\",\"payload\":{\"alert\":true,\"event\":\"janitor\",\"manual_only\":true},\"domain\":\"operations\",\"description\":\"内核内存 ${gb}GB 已超危险阈值 ${KALLOC_CRITICAL_GB}GB，当前不在 ${KALLOC_SAFE_TZ} ${KALLOC_SAFE_HOUR_START}-${KALLOC_SAFE_HOUR_END} 点安全时段，暂不自动重启，请尽快手动重启。\"}" \
          2>/dev/null || true
      fi
    elif [ "$kb" -ge $((KALLOC_ALERT_GB*1024*1024)) ] 2>/dev/null; then
      echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc.1024 偏高 ${gb}GB，上报 Brain 告警"
      janitor_observe_only "kalloc.1024 偏高，仅观察告警" && return 0
      curl -s --max-time 5 -X POST "${BRAIN_URL}/api/brain/tasks" -H "Content-Type: application/json" \
        -d "{\"title\":\"🟡 kalloc.1024 偏高（${KALLOC_ALERT_GB}G 档）（Janitor检测）\",\"priority\":\"P1\",\"task_type\":\"exploratory\",\"status\":\"blocked\",\"blocked_reason\":\"human_intervention_required\",\"mutation_intent\":\"none\",\"payload\":{\"alert\":true,\"event\":\"janitor\",\"manual_only\":true},\"domain\":\"operations\",\"description\":\"内核内存 ${gb}GB 超过 ${KALLOC_ALERT_GB}GB 告警线，缓慢泄漏中，建议本周找空档重启一次。危险线 ${KALLOC_CRITICAL_GB}GB。\"}" \
        2>/dev/null || true
    elif [ "$kb" -ge $((KALLOC_WARN_GB*1024*1024)) ] 2>/dev/null; then
      echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kalloc.1024 ${gb}GB（早期预警，仅记日志）"
    fi
  }

  check_kalloc_guard

  # ── 工具函数 ──────────────────────────────────────
  # etime 格式（[[DD-]HH:]MM:SS）转秒数；非法输入返回 0。
  # 勿删 10#：前导零会被 bash 按八进制解析，days=08/09（进程运行满 8 天）曾致命报错
  etime_to_secs() {
    local elapsed="$1"
    local secs=0
    local re='^([0-9]+-)?[0-9]{1,2}(:[0-9]{2}){0,2}$'
    if ! [[ "$elapsed" =~ $re ]]; then
      echo 0
      return
    fi
    if echo "$elapsed" | command grep -q '-'; then
      local days rest
      days=$(echo "$elapsed" | cut -d'-' -f1)
      rest=$(echo "$elapsed" | cut -d'-' -f2)
      secs=$((10#$days * 86400))
      elapsed="$rest"
    fi
    local parts
    IFS=: read -ra parts <<< "$elapsed"
    case ${#parts[@]} in
      3) secs=$((secs + 10#${parts[0]}*3600 + 10#${parts[1]}*60 + 10#${parts[2]})) ;;
      2) secs=$((secs + 10#${parts[0]}*60 + 10#${parts[1]})) ;;
      1) secs=$((secs + 10#${parts[0]})) ;;
    esac
    echo "$secs"
  }

  # 向上遍历父进程链，找最近 shell 祖先
  find_shell_ancestor() {
    local pid=$1
    local current=$pid
    local depth=0
    local max_depth=20
    while [ $depth -lt $max_depth ]; do
      local ppid
      ppid=$(ps -o ppid= -p "$current" 2>/dev/null | tr -d ' ')
      [ -z "$ppid" ] || [ "$ppid" = "0" ] && break
      [ "$ppid" = "1" ] && { echo "$current"; return; }
      local comm
      comm=$(ps -o comm= -p "$ppid" 2>/dev/null | tr -d ' ')
      case "$comm" in
        *zsh*|*bash*) echo "$ppid" ;;
      esac
      current=$ppid
      depth=$((depth + 1))
    done
  }

  # 检查祖先链中是否有活着的 claude 进程
  has_live_claude_ancestor() {
    local pid=$1
    local current=$pid
    local depth=0
    local max_depth=20
    while [ $depth -lt $max_depth ]; do
      local ppid
      ppid=$(ps -o ppid= -p "$current" 2>/dev/null | tr -d ' ')
      [ -z "$ppid" ] || [ "$ppid" = "0" ] || [ "$ppid" = "1" ] && return 1
      local comm
      comm=$(ps -o comm= -p "$ppid" 2>/dev/null)
      if echo "$comm" | grep -qi "claude"; then
        return 0
      fi
      current=$ppid
      depth=$((depth + 1))
    done
    return 1
  }

  # Brain DB 检查：是否有 in_progress 任务
  has_brain_inprogress_task() {
    local resp
    resp=$(curl -s --max-time 3 "${BRAIN_URL}/api/brain/tasks?status=in_progress&limit=50" 2>/dev/null)
    [ -z "$resp" ] && return 0  # Brain 不可达 → 保守
    local count
    count=$(echo "$resp" | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d))" 2>/dev/null || echo "0")
    [ "$count" -gt 0 ] && return 0
    return 1
  }

  # .dev-lock 检查：是否有活跃 dev session
  has_active_dev_lock() {
    local wt_dir="$CECELIA_REPO/.claude/worktrees"
    if [ -d "$wt_dir" ]; then
      local lock_count
      lock_count=$(find "$wt_dir" -maxdepth 2 -name ".dev-lock.*" 2>/dev/null | wc -l | tr -d ' ')
      [ "$lock_count" -gt 0 ] && return 0
    fi
    local main_lock
    main_lock=$(find "$CECELIA_REPO" -maxdepth 1 -name ".dev-lock.*" 2>/dev/null | wc -l | tr -d ' ')
    [ "$main_lock" -gt 0 ] && return 0
    return 1
  }

  # 判断 vitest/node 进程是否为孤儿（三层保护）
  is_orphan() {
    local pid=$1

    # 保护层 A：TTY 检查——有 TTY 的进程绝对不杀
    local tty
    tty=$(ps -o tty= -p "$pid" 2>/dev/null | tr -d ' ')
    if [ -n "$tty" ] && [ "$tty" != "??" ]; then
      return 1
    fi

    # 保护层 B：祖先链遍历——找到 tmux/screen/sshd/login/claude → 不杀
    local current=$pid
    local depth=0
    local max_depth=20
    while [ $depth -lt $max_depth ]; do
      local ppid
      ppid=$(ps -o ppid= -p "$current" 2>/dev/null | tr -d ' ')
      [ -z "$ppid" ] || [ "$ppid" = "0" ] && break
      [ "$ppid" = "1" ] && break
      local comm
      comm=$(ps -o comm= -p "$ppid" 2>/dev/null)
      if echo "$comm" | grep -qiE "tmux|screen|sshd|login|claude"; then
        return 1
      fi
      current=$ppid
      depth=$((depth + 1))
    done

    # 保护层 C：cmdline 白名单——brain/server.js、cecelia-bridge.cjs、n8n → 不杀
    local cmdline
    cmdline=$(ps -o command= -p "$pid" 2>/dev/null || echo "")
    if echo "$cmdline" | grep -qE "brain/server\.js|cecelia-bridge\.cjs|n8n"; then
      return 1
    fi

    # 最终判断：PPID=1 → 真实孤儿
    local ppid_final
    ppid_final=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
    [ "$ppid_final" = "1" ] && return 0

    return 1
  }

  # 判断 claude 进程是否为孤儿（双重验证）
  is_claude_orphan() {
    local pid=$1
    local tty=$2
    local ppid=$3

    # 条件1: 无终端（有头进程绝对不动）
    [ "$tty" != "??" ] && return 1

    # 条件2: ppid=1（父进程已死）
    [ "$ppid" != "1" ] && return 1

    # 条件3: 白名单服务进程不动
    local cmdline
    cmdline=$(ps -o command= -p "$pid" 2>/dev/null || echo "")
    if echo "$cmdline" | grep -qE "brain/server\.js|cecelia-bridge\.cjs|n8n"; then
      return 1
    fi

    # 条件4（保守）: Brain 有 in_progress 任务 → 跳过
    if has_brain_inprogress_task; then
      return 1
    fi

    # 条件5（保守）: 有 .dev-lock 文件 → 跳过
    if has_active_dev_lock; then
      return 1
    fi

    return 0
  }

  # vitest/node 通用 kill 函数
  kill_if_orphan() {
    local pid="$1"
    local threshold="${2:-$ACTIVE_THRESHOLD}"
    [ -z "$pid" ] && return

    local elapsed secs
    elapsed=$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')
    [ -z "$elapsed" ] && return
    secs=$(etime_to_secs "$elapsed")
    [ -z "$secs" ] && { echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] etime_to_secs 解析失败 elapsed=$elapsed pid=${pid}，保守跳过"; secs=0; }
    [ "$secs" -lt "$threshold" ] && return

    # 常驻服务豁免（launchd 托管 + 显式白名单，判据见文件上方 is_exempt_resident_service）
    local cmd
    cmd=$(ps -o command= -p "$pid" 2>/dev/null)
    is_exempt_resident_service "$pid" "$cmd" && return

    if is_orphan "$pid"; then
      janitor_observe_only "node/vitest 孤儿候选 pid=$pid (${secs}s)" && return 0
      kill "$pid" 2>/dev/null
      sleep 1
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
      # kill 后复查：无 sudo 杀非本人进程会 EPERM 静默失败，仍存活 → 打 kill-failed 不计数
      sleep 1
      if kill -0 "$pid" 2>/dev/null; then
        echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kill-failed node/vitest pid=$pid 仍存活（疑似权限不足），不计数"
        return
      fi
      KILLED=$((KILLED + 1))
      echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] killed node/vitest orphan pid=$pid (${secs}s)"
    fi
  }

  # kill 后回报 Brain
  notify_brain_orphan_killed() {
    local pid="$1" cwd="$2"
    janitor_observe_only "Brain 孤儿回报 pid=$pid" && return 0
    [ -z "$cwd" ] && return 0

    local lockfile branch
    lockfile=$(ls "$cwd"/.dev-lock.* 2>/dev/null | head -1)
    [ -z "$lockfile" ] && return 0

    branch=$(grep "^branch:" "$lockfile" 2>/dev/null | awk '{print $2}' | tr -d '[:space:]')
    [ -z "$branch" ] && return 0

    echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] 孤儿回报 Brain：pid=$pid branch=$branch"

    local task_id
    task_id=$(grep "^task_id:" "$lockfile" 2>/dev/null | awk '{print $2}' | tr -d '[:space:]')

    if [ -n "$task_id" ]; then
      curl -s --max-time 5 -X PATCH "${BRAIN_URL}/api/brain/tasks/${task_id}" \
        -H "Content-Type: application/json" \
        -d "{\"status\":\"failed\",\"custom_props\":{\"fail_reason\":\"orphan_killed_by_janitor\",\"branch\":\"${branch}\",\"killed_pid\":${pid}}}" \
        > /dev/null 2>&1 || true
      echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] Brain 已更新：task=${task_id} → failed (orphan_killed_by_janitor)"
    else
      curl -s --max-time 5 -X POST "${BRAIN_URL}/api/brain/tasks" \
        -H "Content-Type: application/json" \
        -d "{\"title\":\"[janitor] 孤儿分支 ${branch} 任务需重调度\",\"task_type\":\"exploratory\",\"status\":\"blocked\",\"blocked_reason\":\"human_intervention_required\",\"mutation_intent\":\"none\",\"payload\":{\"alert\":true,\"event\":\"janitor\",\"manual_only\":true},\"domain\":\"operations\",\"priority\":\"p2\",\"description\":\"orphan_killed_by_janitor: pid=${pid} branch=${branch}\"}" \
        > /dev/null 2>&1 || true
      echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] Brain 已告警：分支=$branch 需重调度 (orphan_killed_by_janitor)"
    fi
  }

  # claude 专用 kill 函数
  kill_if_claude_orphan() {
    local pid="$1" tty="$2" ppid="$3"
    local threshold="${4:-$ACTIVE_THRESHOLD}"
    [ -z "$pid" ] && return

    local elapsed secs
    elapsed=$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')
    [ -z "$elapsed" ] && return
    secs=$(etime_to_secs "$elapsed")
    [ -z "$secs" ] && { echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] etime_to_secs 解析失败 elapsed=$elapsed pid=${pid}，保守跳过"; secs=0; }
    [ "$secs" -lt "$threshold" ] && return

    # 常驻服务豁免（同 kill_if_orphan，共用 is_exempt_resident_service）
    local cmd
    cmd=$(ps -o command= -p "$pid" 2>/dev/null)
    is_exempt_resident_service "$pid" "$cmd" && return

    if is_claude_orphan "$pid" "$tty" "$ppid"; then
      janitor_observe_only "claude 孤儿候选 pid=$pid (${secs}s)" && return 0
      local cwd
      cwd=$(lsof -p "$pid" -a -d cwd -Fn 2>/dev/null | grep '^n' | head -1 | sed 's/^n//')

      kill "$pid" 2>/dev/null
      sleep 1
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
      # kill 后复查
      sleep 1
      if kill -0 "$pid" 2>/dev/null; then
        echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] kill-failed claude pid=$pid 仍存活（疑似权限不足），不计数"
        return
      fi
      KILLED=$((KILLED + 1))
      echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] killed claude orphan pid=$pid tty=$tty ppid=$ppid (${secs}s)"

      notify_brain_orphan_killed "$pid" "$cwd"
    fi
  }

  # ── 扫描 vitest/jest 孤儿 ─────────────────────────
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    PID=$(echo "$line" | awk '{print $2}')
    kill_if_orphan "$PID" "$ACTIVE_THRESHOLD"
  done < <(ps aux | grep -E "node.*vitest|node.*jest" | grep -v grep)

  # ── 扫描普通 node 孤儿（排除服务进程）──────────────
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    PID=$(echo "$line" | awk '{print $2}')
    kill_if_orphan "$PID" "$ACTIVE_THRESHOLD"
  done < <(ps aux | grep "node" | grep -v grep | grep -v "brain\|server\|n8n\|vscode\|bridge")

  # ── 扫描 claude 孤儿（v4.0 新逻辑）─────────────────
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    PID=$(echo "$line" | awk '{print $2}')
    TTY=$(echo "$line" | awk '{print $7}')
    PROC_PPID=$(ps -o ppid= -p "$PID" 2>/dev/null | tr -d ' ')
    [ -z "$PROC_PPID" ] && continue
    kill_if_claude_orphan "$PID" "$TTY" "$PROC_PPID" "$ACTIVE_THRESHOLD"
  done < <(ps aux | grep -E " claude$| claude " | grep -v grep)

  if [ "$KILLED" -gt 0 ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] 清理完成：killed $KILLED 个孤儿进程（内存 ${MEM_PCT}%，CPU ${CPU_PCT}%）"
  fi

  # ── audiomxd 蓝牙路由死循环兜底 v2 ────────────────────────────────────────
  AUDIOMXD_CPU_THRESHOLD=80
  for audiomxd_pid in $(pgrep -x audiomxd 2>/dev/null); do
    audiomxd_cpu=$(ps -o %cpu= -p "$audiomxd_pid" 2>/dev/null | tr -d ' ' | cut -d. -f1)
    if [ -n "$audiomxd_cpu" ] && [ "$audiomxd_cpu" -ge "$AUDIOMXD_CPU_THRESHOLD" ] 2>/dev/null; then
      audiomxd_nice=$(ps -o nice= -p "$audiomxd_pid" 2>/dev/null | tr -d ' ')
      if [ "$audiomxd_nice" != "20" ]; then
        janitor_observe_only "audiomxd 降优先级候选 pid=$audiomxd_pid" && continue
        if sudo -n /usr/sbin/taskpolicy -b -p "$audiomxd_pid" 2>/dev/null && \
           sudo -n /usr/bin/renice 20 -p "$audiomxd_pid" >/dev/null 2>&1; then
          echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] jailed audiomxd pid=${audiomxd_pid}（CPU ${audiomxd_cpu}%，已钉死E核后台nice20，蓝牙路由死循环兜底v2）"
        fi
      fi
    fi
  done

  # 已退出的 harness relay 容器每轮顺手清一次（留 1h 尸检窗口）
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 \
     && ! janitor_observe_only "已退出容器 prune 候选"; then
    relay_prune_out=$(docker container prune -f --filter "until=1h" 2>/dev/null || true)
    relay_reclaimed=$(echo "$relay_prune_out" | grep "Total reclaimed space" | awk -F': ' '{print $2}')
    [ -n "$relay_reclaimed" ] && [ "$relay_reclaimed" != "0B" ] && \
      echo "$(date '+%Y-%m-%d %H:%M:%S') [frequent] 已退出容器 prune 回收 ${relay_reclaimed}"
  fi
  exit 0
fi

# ─────────────────────────────────────────────
# daily 模式：磁盘清理
# ─────────────────────────────────────────────
JANITOR_RELEASE_ROOT="$CECELIA_REPO"
if [[ "${JANITOR_ISOLATED_RELEASE:-0}" == 1 ]]; then
  CECELIA_REPO="$HOME/perfect21/cecelia-deploy-main"
  for git_var in "${!GIT_@}"; do unset "$git_var" || exit 1; done
  if [[ "$MODE" != daily || "$HOME" != /* || "$HOME" == / ||
        ! -d "$CECELIA_REPO/.git" || -L "$CECELIA_REPO/.git" ||
        "$(cd "$CECELIA_REPO" && pwd -P)" != "$CECELIA_REPO" ||
        "$(git -C "$CECELIA_REPO" rev-parse --show-toplevel)" != "$CECELIA_REPO" ||
        ! -f "$JANITOR_RELEASE_ROOT/scripts/ops/cecelia-worktrees.sh" ||
        ! -f "$JANITOR_RELEASE_ROOT/scripts/dev/worktree/accepted_cleanup.py" ]]; then
    echo "独立发行目录或既有运维目标不符" >&2
    exit 1
  fi
  origin=$(git -C "$CECELIA_REPO" remote get-url origin) || exit 1
  case "${origin%.git}" in
    https://github.com/perfectuser21/cecelia|git@github.com:perfectuser21/cecelia|ssh://git@github.com/perfectuser21/cecelia) ;;
    *) echo "既有运维目标仓库不符" >&2; exit 1 ;;
  esac
fi
LOG_FILE="/tmp/janitor-$(date +%Y%m%d).log"
# BEFORE 用于计算释放空间（非 macOS 时可能 df 无 /System/Volumes/Data，容错）
BEFORE=$(df "$DISK_VOL" 2>/dev/null | tail -1 | awk '{print $3}' || echo "0")

log() { echo "${DRY_TAG}[$(date '+%H:%M:%S')] $1" | tee -a "$LOG_FILE"; }

log "=== Janitor v5.0 开始清扫 $(date '+%Y-%m-%d')$(${DRY_RUN} && echo ' [DRY-RUN]') ==="

# ── 步骤辅助：记录步骤 FAIL ───────────────────────────────────────────────
# 当某步骤 N>0 但 M=0 时调用此函数
step_fail() {
  local step_num="$1" msg="$2"
  log "  [FAIL] 步骤${step_num}: $msg"
  FAILED_STEPS="${FAILED_STEPS}步骤${step_num} "
}

# 1. Brain/Bridge LaunchDaemon 日志截断（>10M 保留最后 1000 行）
log "[1/$TOTAL_STEPS] Brain/Bridge 服务日志..."
LOGS_DIR="$CECELIA_REPO/logs"
truncated=0
if ! $DRY_RUN; then
  for logfile in brain.log brain-error.log bridge.log bridge-error.log frontend.log frontend-error.log; do
    f="$LOGS_DIR/$logfile"
    if [ -f "$f" ]; then
      size_kb=$(du -k "$f" | awk '{print $1}')
      if [ "$size_kb" -gt 10240 ]; then
        tail -1000 "$f" > "$f.tmp" && mv "$f.tmp" "$f"
        truncated=$((truncated + 1))
        log "  ↳ $logfile 截断（原 ${size_kb}K）"
      fi
    fi
  done
fi
log "  ✓ 截断 $truncated 个日志"

# 2. /tmp/cecelia-*.log 旧运行日志（>3天删除）
log "[2/$TOTAL_STEPS] Cecelia 旧运行日志..."
if ! $DRY_RUN; then
  deleted=$(find /tmp -maxdepth 1 -name "cecelia-*.log" -mtime +3 -delete -print 2>/dev/null | wc -l | tr -d ' ')
  deleted2=$(find /tmp -maxdepth 1 \( -name "cecelia-err.*" -o -name "cecelia-out.*" \) -mtime +1 -delete -print 2>/dev/null | wc -l | tr -d ' ')
else
  deleted=$(find /tmp -maxdepth 1 -name "cecelia-*.log" -mtime +3 -print 2>/dev/null | wc -l | tr -d ' ')
  deleted2=0
fi
log "  ✓ 检测 $((deleted + deleted2)) 个日志 / 清理 $((DRY_RUN && echo 0 || echo $((deleted + deleted2))))"

# 3. Claude JSONL 会话记录（>7天删除）
log "[3/$TOTAL_STEPS] Claude 会话记录..."
jsonl_detected=0
jsonl_deleted=0
for account_dir in "$HOME"/.claude-account*/projects/ "$HOME"/.claude/projects/; do
  if [ -d "$account_dir" ]; then
    count=$(find "$account_dir" -name "*.jsonl" -mtime +7 -print 2>/dev/null | wc -l | tr -d ' ')
    jsonl_detected=$((jsonl_detected + count))
    if ! $DRY_RUN; then
      find "$account_dir" -name "*.jsonl" -mtime +7 -delete 2>/dev/null || true
      jsonl_deleted=$((jsonl_deleted + count))
    fi
  fi
done
log "  ✓ 检测 $jsonl_detected 个 JSONL 文件 / 清理 $jsonl_deleted 个"

# 4. npm cache 清理
log "[4/$TOTAL_STEPS] npm cache..."
if command -v npm >/dev/null 2>&1; then
  if ! $DRY_RUN; then
    npm cache clean --force 2>/dev/null && log "  ✓ npm cache 已清理" || log "  ✗ 跳过"
  else
    log "  ✓ [dry-run] 跳过 npm cache 清理"
  fi
else
  log "  ✗ 跳过（npm 不存在）"
fi

# 5. Homebrew cache 清理（>7天）
log "[5/$TOTAL_STEPS] Homebrew cache..."
if command -v brew >/dev/null 2>&1; then
  if ! $DRY_RUN; then
    brew cleanup --prune=7 2>/dev/null && log "  ✓ brew cache 已清理" || log "  ✗ 跳过"
  else
    log "  ✓ [dry-run] 跳过 brew cache 清理"
  fi
else
  log "  ✗ 跳过（brew 不存在）"
fi

# 6. /tmp 旧随机临时目录（>1天）
log "[6/$TOTAL_STEPS] /tmp 旧临时目录..."
if ! $DRY_RUN; then
  find /tmp -maxdepth 1 -type d -mtime +1 \
    ! -name "snap-private-tmp" ! -name "systemd-private-*" \
    ! -name "cecelia*" ! -name "claude*" ! -name "vscode*" \
    ! -name "puppeteer*" ! -name "playwright*" ! -name "zenithjoy*" \
    ! -name "tsx-*" ! -name "node_modules" ! -name "tmp" ! -name "." \
    2>/dev/null -exec rm -rf {} + 2>/dev/null || true
fi
log "  ✓ 清理完"

# 7. .prd/.dod/.dev-mode 残留文件（>3天删除）
log "[7/$TOTAL_STEPS] 开发残留文件..."
residual=0
if [ -d "$CECELIA_REPO" ]; then
  for pattern in ".prd-*" ".dod-*" ".dev-mode*" ".dev-incident-log*" ".dev-feedback-report*"; do
    if ! $DRY_RUN; then
      count=$(find "$CECELIA_REPO" -maxdepth 1 -name "$pattern" -mtime +3 -delete -print 2>/dev/null | wc -l | tr -d ' ')
    else
      count=$(find "$CECELIA_REPO" -maxdepth 1 -name "$pattern" -mtime +3 -print 2>/dev/null | wc -l | tr -d ' ')
    fi
    residual=$((residual + count))
  done
fi
log "  ✓ 删除 $residual 个残留文件"

# 8. Git 孤儿分支清理（内联实现，外部 gc 脚本调用已移除）
log "[8/$TOTAL_STEPS] Git 孤儿分支..."
branch_detected=0
branch_cleaned=0
if [ -d "$CECELIA_REPO/.git" ]; then
  cd "$CECELIA_REPO" || exit 1
  scan_complete=false
  while IFS= read -r event; do
    case "$event" in
      done) scan_complete=true ;;
      detected) branch_detected=$((branch_detected + 1)) ;;
      cleaned) branch_cleaned=$((branch_cleaned + 1)) ;;
      *) log "  ↳ $event" ;;
    esac
  done < <(python3 - "$DRY_RUN" <<'PY'
import json
import os
import re
import subprocess
import sys

REPO = "perfectuser21/cecelia"
QUERY = ('query($branch:String!){repository(owner:"perfectuser21",name:"cecelia"){'
         'nameWithOwner pullRequests(headRefName:$branch,states:[OPEN],first:1){totalCount}}}')
ERRORS = (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError)


def run(*args):
    result = subprocess.run(args, capture_output=True, check=True, timeout=5, encoding="utf-8")
    if result.stderr and args[:2] != ("git", "branch"):
        raise ValueError("查询产生警告")
    return result.stdout


def registered_refs():
    data = run("git", "worktree", "list", "--porcelain", "-z")
    if not data.endswith("\0\0"):
        raise ValueError("工作树登记不完整")
    refs = set()
    for record in data[:-2].split("\0\0"):
        path, head, state, *_ = record.split("\0")
        if not path.startswith("worktree /") or not re.fullmatch(r"HEAD [0-9a-f]{40}(?:[0-9a-f]{24})?", head):
            raise ValueError("工作树登记异常")
        if state == "detached":
            continue
        if not state.startswith("branch refs/heads/"):
            raise ValueError("工作树分支不明")
        refs.add(state[len("branch "):])
    return refs


def candidates():
    if run("git", "rev-parse", "--show-toplevel") != os.getcwd() + "\n":
        raise ValueError("仓库路径不符")
    origin = run("git", "remote", "get-url", "origin").rstrip("\n")
    if not re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
                        + REPO + r"(?:\.git)?", origin):
        raise ValueError("仓库身份不符")
    registered = registered_refs()
    current = run("git", "symbolic-ref", "HEAD").rstrip("\n")
    if current not in registered:
        raise ValueError("当前分支登记不符")
    fmt = "%(refname) %(objectname) %(symref)"
    rows = run("git", "for-each-ref", "--merged=refs/heads/main", "--format=" + fmt, "refs/heads")
    result = {}
    main_found = False
    for row in rows.rstrip("\n").split("\n"):
        ref, oid, protected = row.split(" ")
        if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", oid):
            raise ValueError("分支身份不明")
        if ref == "refs/heads/main" and not protected:
            main_found = True
        if ref in registered or protected:
            continue
        if ref.startswith(("refs/heads/cp-", "refs/heads/worktree-", "refs/heads/feature/")):
            result[ref] = oid
    if not main_found:
        raise ValueError("无法确认主分支")
    return result


def reject_constant(value):
    raise ValueError("JSON 数值无效")


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("JSON 字段重复")
    return obj


def no_open_pr(branch):
    raw = run("gh", "api", "graphql", "--hostname", "github.com",
              "-f", "query=" + QUERY, "-f", "branch=" + branch)
    response = json.loads(raw, parse_constant=reject_constant, object_pairs_hook=unique_object)
    repo = response["data"]["repository"]
    count = repo["pullRequests"]["totalCount"]
    if "errors" in response or repo["nameWithOwner"] != REPO or type(count) is not int or count < 0:
        raise ValueError("PR 响应不符")
    return count == 0


try:
    initial = candidates()
except ERRORS as error:
    print(f"无法确认 Git 分支状态，全部保留（{type(error).__name__}）")
    sys.exit(1)

for ref, oid in initial.items():
    branch = ref[len("refs/heads/"):]
    try:
        if not no_open_pr(branch):
            continue
        print("detected")
        if sys.argv[1] == "true":
            continue
        if not no_open_pr(branch) or candidates().get(ref) != oid:
            print(f"分支或 PR 状态变化，保留 {branch}")
            continue
    except ERRORS as error:
        print(f"无法确认 Git 或 PR 状态，保留 {branch}（{type(error).__name__}）")
        continue
    try:
        run("git", "branch", "-d", "--", branch)
        print("cleaned")
        print(f"删除分支: {branch}")
    except ERRORS:
        print(f"无法删除分支: {branch}")
print("done")
PY
  )
  $scan_complete || step_fail "8" "无法完成 Git 分支扫描，保留现场"

  # dry-run 下清理数为 0
  if $DRY_RUN; then
    log "  [dry-run] 检测 $branch_detected / 清理 0 个孤儿分支"
  else
    log "  检测 $branch_detected / 清理 $branch_cleaned 个孤儿分支"
    # FAIL 判断：N>0 但 M=0
    if [ "$branch_detected" -gt 0 ] && [ "$branch_cleaned" -eq 0 ]; then
      step_fail "8" "检测 ${branch_detected} 个孤儿分支但清理 0 个"
    fi
  fi
else
  # 环境断裂不许静默：仓库根解析失败 = 步骤8整体失效，必须计入 FAILED_STEPS
  log "  ✗ 跳过（git 仓库不存在）"
  step_fail "8" "git 仓库不存在（CECELIA_REPO=${CECELIA_REPO} 解析失败，疑软链/路径问题）"
fi

log "[9/$TOTAL_STEPS] 残留 worktree..."
wt_detected=0
wt_cleaned=0

if [[ -d "$HOME/worktrees/cecelia" ]]; then
  wt_args=()
  if $DRY_RUN; then wt_args+=(--dry-run); fi
  bash "$JANITOR_RELEASE_ROOT/scripts/ops/cecelia-worktrees.sh" "${wt_args[@]}" ||
    step_fail "9" "Cecelia 工作树回收无法确认，保留现场"
fi

for scan_dir in "$HOME/worktrees/zenithjoy"; do
  [ -d "$scan_dir" ] || continue

  for wt_path in "$scan_dir"/*/; do
    [ -d "$wt_path" ] || continue
    wt_path="${wt_path%/}"  # 去除尾部斜杠

    # 判断 mtime > 24h
    wt_mtime=$(stat -c %Y "$wt_path" 2>/dev/null || stat -f %m "$wt_path" 2>/dev/null || echo "0")
    now=$(date +%s)
    age_secs=$(( now - wt_mtime ))
    if [ "$age_secs" -lt 86400 ]; then
      continue  # 未满 24h，跳过
    fi

    # ── Guard A 三查：任一条件满足 → 保护，不删 ──────────
    # Guard A-1: git worktree list 在册
    if git -C "$wt_path" worktree list --porcelain 2>/dev/null | grep -q "worktree $wt_path"; then
      continue  # 已注册，PROTECTED
    fi
    # 也检查宿主仓库是否注册了此路径
    if git worktree list --porcelain 2>/dev/null | grep -q "worktree $wt_path"; then
      continue  # 已注册，PROTECTED
    fi

    # Guard A-2: 目录有未提交改动
    if git -C "$wt_path" status --short 2>/dev/null | grep -q .; then
      continue  # 有改动，PROTECTED
    fi

    # Guard A-3: 含 .dev-lock* 文件
    if find "$wt_path" -maxdepth 1 -name ".dev-lock*" 2>/dev/null | grep -q .; then
      continue  # 有 .dev-lock，PROTECTED
    fi

    # 无 open PR 检查
    wt_branch=$(git -C "$wt_path" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
    if [ -n "$wt_branch" ] && [ "$wt_branch" != "HEAD" ]; then
      pr_count=$(gh pr list --head "$wt_branch" --state open --json number -q '.[0].number' 2>/dev/null || echo "")
      if [ -n "$pr_count" ]; then
        continue  # 有 open PR，PROTECTED
      fi
    fi

    wt_detected=$((wt_detected + 1))
    if ! $DRY_RUN; then
      if rm -rf "$wt_path" 2>/dev/null; then
        wt_cleaned=$((wt_cleaned + 1))
        log "  ↳ 删除孤儿 worktree: $wt_path"
      else
        log "  ↳ 无法删除: ${wt_path}（跳过）"
      fi
    fi
  done
done

if $DRY_RUN; then
  log "  [dry-run] 检测 $wt_detected / 清理 0 个孤儿 worktree"
else
  log "  检测 $wt_detected / 清理 $wt_cleaned 个孤儿 worktree"
  # FAIL 判断：N>0 但 M=0
  if [ "$wt_detected" -gt 0 ] && [ "$wt_cleaned" -eq 0 ]; then
    step_fail "9" "检测 ${wt_detected} 个孤儿 worktree 但清理 0 个"
  fi
fi

# 10. 仅清理容器。验收中的 Brain 候选镜像可能尚无容器引用。
log "[10/$TOTAL_STEPS] Docker 容器清理..."
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  if ! $DRY_RUN; then
    prune_out=$(docker container prune -f --filter "until=1h" 2>/dev/null || true)
    reclaimed=$(echo "$prune_out" | grep "Total reclaimed space" | awk -F': ' '{print $2}')
    [ -z "$reclaimed" ] && reclaimed="0B"
    log "  ✓ container prune 回收 ${reclaimed}"
  else
    log "  ✓ [dry-run] 跳过 Docker 清理"
  fi
else
  log "  ✗ 跳过（docker 不可用）"
fi

# ── 结果计算 ──────────────────────────────────────────────────────────────
AFTER=$(df "$DISK_VOL" 2>/dev/null | tail -1 | awk '{print $3}' || echo "0")
FREED_MB=$(( (BEFORE - AFTER) / 1024 ))
CURRENT=$(df -h "$DISK_VOL" 2>/dev/null | tail -1 | awk '{print $3 "/" $2 " (" $5 ")"}' || echo "N/A")
log ""
log "=== 清扫完成 ==="
log "释放: ${FREED_MB}MB | 当前: $CURRENT"

# ── 磁盘告警：超70%时 POST Brain ──────────────────────────────────────────
# DISK_PCT 允许通过环境变量注入（测试用）
if [ -n "${DISK_PCT:-}" ]; then
  USAGE_PCT="$DISK_PCT"
else
  USAGE_PCT=$(df "$DISK_VOL" 2>/dev/null | tail -1 | awk '{print $5}' | tr -d '%' || echo "0")
fi
AVAIL_GB=$(df -g "$DISK_VOL" 2>/dev/null | tail -1 | awk '{print $4}' || df -BG "$DISK_VOL" 2>/dev/null | tail -1 | awk '{print $4}' | tr -d 'G' || echo "0")

if [ "${USAGE_PCT:-0}" -gt 70 ] 2>/dev/null && ! $DRY_RUN; then
  log "⚠️  磁盘 ${USAGE_PCT}%，超警戒线！"
  # description= 必须非空且含磁盘水位数值（PRD BEHAVIOR-04）
  description="磁盘使用率 ${USAGE_PCT}% 超过 70% 警戒线，可用空间约 ${AVAIL_GB}GB，请人工检查并清理大文件。"
  curl -s -X POST "${BRAIN_URL}/api/brain/tasks" \
    -H "Content-Type: application/json" \
    -d "{\"title\":\"🚨 磁盘告警 ${USAGE_PCT}%，需人工检查\",\"priority\":\"P0\",\"skill\":\"/janitor\",\"task_type\":\"exploratory\",\"status\":\"blocked\",\"blocked_reason\":\"human_intervention_required\",\"mutation_intent\":\"none\",\"payload\":{\"alert\":true,\"event\":\"janitor\",\"manual_only\":true},\"domain\":\"operations\",\"description\":\"${description}\"}" \
    2>/dev/null || log "  Brain 不可达，告警已本地记录"
fi

# ── 水位台账：~/janitor-ledger.csv 每次追加一行（日志目录可选）────────────────
# mkdir -p ~/logs 备用（若外部有 logs 目录则台账也可放入）
mkdir -p "${HOME}/logs" 2>/dev/null || true
TS=$(date '+%Y-%m-%dT%H:%M:%S')
FAILED_STEPS_TRIM="${FAILED_STEPS:-}"
# 格式: ts,used_pct,avail_gb,orphan_worktrees,stale_images,failed_steps
# 写入 ~/janitor-ledger.csv（与测试注入 HOME 的路径对齐）
echo "${TS},${USAGE_PCT:-0},${AVAIL_GB:-0},${wt_cleaned:-0},0,${FAILED_STEPS_TRIM}" >> "${HOME}/janitor-ledger.csv" 2>/dev/null || true

# ── 最终退出码 ──────────────────────────────────────────────────────────────
if $DRY_RUN; then
  log "=== dry-run 完成，退出 0 ==="
  exit 0
fi

if [ -n "$FAILED_STEPS" ]; then
  log "[FAIL] 以下步骤检测到残留但清理失败：${FAILED_STEPS}"
  exit 1
fi

exit 0
