# Bug PrepPRD：已验签合并任务被 orphan 误记失败后无法结单

## 症状

编码任务已有完整冻结 DoD、独立验签 PASS，且精确候选 HEAD 已在 GitHub 合并；普通终态 PATCH 卡行锁后，orphan detector 将任务写成 failed，现有状态机拒绝恢复结单。

## 根因假设

正常结单和 orphan 失败写入存在竞争，后者能覆盖业务已完成事实；现有通用 PATCH 正确地禁止一般 failed→completed，却没有一个重新读取 GitHub 原生事实并复验冻结证据的窄恢复边界。

## 关联上下文

- 相关任务：3009e535-bedc-4c50-b3a6-f58ea6a7dbae
- 相关 PR：perfectuser21/cecelia#7106
- 相关独立验收：49e650b6-3562-3054-43da-bdf4ad9609b6
- 相关 Issue / 历史决策：未匹配到

## 修法

增加正式受控恢复入口及纯核验/结单函数。仅接受 orphan_detected failed、完整冻结 DoD 和可由现役 public key 验签的独立 PASS；从 GitHub 原生读回同 repo、PR、HEAD、MERGED 与 merge SHA，在短事务内 CAS 重验并原子保留原证据、写 completed、合并时间和审计。重复请求返回同一结果。任何身份、签名、HEAD、合并状态或 orphan 来源不符均拒绝。

## Regression Test 计划

先通过正式入口复现“完整证据且已合并仍因 failed 不能结单”；覆盖成功、replay 幂等、无签名、HEAD 变化、未合并、非 orphan 六类行为。真实 PostgreSQL 回归调用生产结单函数，GitHub 边界使用可注入原生读回函数。

## 验收标准

- [ ] failing test 先 commit（commit-1）
- [ ] 修复代码让 test 变绿（commit-2）
- [ ] 已为本 bug 配 proven-to-fire 守卫（隔离副本破坏生产判断后业务断言报红）
- [ ] 真实 PostgreSQL 验证原子写入与 replay 幂等
- [ ] CI 全绿
- [ ] 已签名且已合并的孤儿误报任务通过正式入口幂等结单，身份或证据不符时拒绝。
