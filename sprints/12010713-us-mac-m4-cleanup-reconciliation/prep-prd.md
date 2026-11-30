# Bug PrepPRD：历史 blocked cleanup 回执无法安全进入生产账本

## 症状

七条 `us-mac-m4` cancelled attempt 的 cleanup outbox 已有真实 Worker 清理证据，但记录停在 `blocked`；自动 worker 不会重租 blocked，普通 confirm 又要求当前租约，因此容量账无法收敛。

## 根因假设

`blocked` 被正确排除在自动重试之外，但系统缺少独立的历史对账入口。通用 production transport 还会从当前 attempt 重载租约，而 parent terminal 已清空当前租约，无法使用 outbox 冻结的旧租约取得并核验 terminal 回执。

## 关联上下文

- 相关能力：Poteto 生产 Harness cleanup 对账
- 相关 Issue：未匹配到现存 issue
- 相关历史决策：PR #4890 的 cleanup lease fencing、append-only decision logging

## 修法

增加受内部鉴权保护、默认 preview、仅接受显式 attempt ID 的精确对账入口。入口仅处理身份完整且仍为 blocked 的 parent-terminal cancelled attempt，使用 outbox 冻结的旧租约访问现役 Worker，核验机器、attempt 与 HMAC terminal 回执；再以原记录快照原子 CAS，保留旧错误并追加回执 decision。重复运行只读返回已确认结果。缺远端身份、在途、错机器、错租约、错签名或资源仍在均拒绝。

部署时还必须通过 `HISTORICAL_CLEANUP_RECONCILIATION_ATTEMPT_IDS` 配置上级复核过的七个精确 attempt UUID；服务端固定只接受 `us-mac-m4`，allowlist 缺失时 fail closed。preview 可一次核对七条，apply 每次只允许一条，以免批处理中途失败隐藏部分写入。

## Regression Test 计划

先增加真实 PostgreSQL 回归，证明 blocked 记录无法通过现有入口对账，并锁定 preview 不写、显式 apply 才能在真实签名和完整身份下原子确认。配套 HTTP 测试锁定鉴权、显式 ID 与 preview 默认值。

## 验收标准

- [ ] failing test 先 commit（commit-1）
- [ ] 修复代码让 test 变绿（commit-2）
- [ ] 已为本 bug 配 proven-to-fire 守卫（亲眼看它报红过一次）
- [ ] 三道 Brain DevGate 与相关测试通过
- [ ] CI 全绿并合并
- [ ] 仅留下七条目标的只读生产验收计划，不启动生产写入

## 生产只读验收计划（待上级复核）

1. 从原任务的受保护生产证据读取七个 attempt UUID，逐一与拟部署的 allowlist 比对；那条缺历史 `remote_job_id` 的记录必须预期为拒绝，不能以 missing/already_clean 代替身份。
2. 对 `us-mac-m4` 逐条发起七次 preview，请求体每次只包含一个 allowlist UUID 且不设置 `apply:true`；确认身份完整记录仅返回 `eligible` 或已有的 `already_confirmed`，身份不足记录返回拒绝。
3. 将 preview 结果与只读数据库快照对比：outbox status、claim generation、receipt、confirmed_at、旧错误以及 decision 数量均不得变化；同时复核其它机器和非 allowlist attempt 没有变化。
4. 将响应、只读快照和 allowlist 摘要交上级审核。此开发任务不发送 apply 请求，也不改生产 schema、账本或准入配置。
