# Bug PrepPRD：补齐 P-Stack 常规开发任务的独立验收用例登记

## 症状

现有独立验收清单只按全局 criterion 选择用例。Task、候选 HEAD 与受保护 case 没有进入选择边界，常规任务的冻结标准缺覆盖时无法登记；相同文案还可能跨任务借用无关用例。

## 根因假设

issuer 从 Brain 原单读取冻结验收标准后丢弃 Task 维度，只向隔离 probe 发送 `{criterion}`。probe 的 v2 manifest 也只有全局 `criterion → case` 映射，因此“case 存在”和“独立验收方已为这个任务、这个提交登记 case”被错误地视为同一件事。

## 关联上下文

- 相关能力：P-Stack 常规开发任务独立验收
- 相关任务：95d9431c-94c5-45f1-a5c7-18a231b24b0f
- 相关基线：已合并 PR #7103，Mac Studio Team6 独立验收器

## 修法

扩展受保护 manifest v3，用 `repo + task_id + frozen criterion + candidate_revision` 唯一登记 `case_id` 与 case 定义的 canonical SHA-256。issuer 只从 Brain 原单和 GitHub pin 注入身份；probe 精确读回登记并复核受保护 case。v1/v2 继续只读兼容，不提前启用强制门禁。

## Regression Test 计划

先反转现有“没有绑定仍成功”的边界，加入跨任务借用、合法 case 偷换、摘要变化和候选 HEAD 变化反例；再让固定 bug-fix Task 经签名、Worker、Codex 与隔离 probe 的现行入口通过。

## 验收标准

- [x] 目标失败测试先报红
- [ ] 独立方可登记并读回固定 case pin
- [ ] 跨任务、换 case、换摘要、换候选 HEAD 均拒绝
- [ ] v1/v2 历史清单继续可读
- [ ] Team6 Codex 签名与隔离执行链回归通过
- [ ] 不提前启用强制门禁
- [ ] CI 全绿并合并单个 PR
