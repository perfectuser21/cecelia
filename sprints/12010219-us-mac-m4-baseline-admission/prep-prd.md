# Bug PrepPRD：修复 us-mac-m4 的签名准入登记

## 症状

现役 `us-mac-m4` 运行 macOS 27.0.1，但部署登记仍为 15.6.1，健康准入返回 `os_version_drift`；正式 execution-baseline 入口只允许 `xian-mac-m4`。固定镜像内实际工具为 Node v20.20.2、Codex 0.155.1、Git 2.39.5，签名验收却使用宿主 Node v25.8.0、Codex 0.147.0。

## 根因假设

受控基线登记入口将合法机器硬编码为 `xian-mac-m4`，且签名验收把宿主版本策略同时当作固定镜像工具版本期望，混合了两个不同的可信材料域。

## 关联上下文

- 相关能力：Poteto 生产 E2E 独立验收准入
- 相关 Issue：Brain issues 查询未发现更精确的现役问题单
- 相关历史决策：沿用 #7088 的固定镜像、HMAC 回签、清理证据和默认拒绝门
- GP-Anchor：本仓库无 product-map，N/A

## 修法

在现有受控登记表中增加第二个精确允许的 `us-mac-m4` 身份，并为固定镜像摘要绑定独立、可信的镜像工具版本期望。宿主版本策略继续用于宿主健康检查；其他 Mac、错误机器、错误镜像、错误工具、错误签名和证据异常保持拒绝。

## Regression Test 计划

先通过公开 store/proof 入口新增失败测试，分别证明 `us-mac-m4` 正规 CAS 请求当前被 zero-SQL 拒绝，以及真实固定镜像工具版本当前被宿主版本期望拒绝。修复后保留这些测试，并覆盖错误机器、镜像、工具、签名和证据异常。

## 验收标准

- [ ] failing test 先 commit（commit-1）
- [ ] 修复代码让 test 变绿（commit-2）
- [ ] 已为本 bug 配 proven-to-fire 守卫（亲眼看它报红过一次）
- [ ] 隔离真实 canary 使用固定镜像和真实工具版本通过
- [ ] 记录生产操作现有入口与基于旧 version id 的前向补偿回滚证明
- [ ] CI 全绿且 PR 合并

