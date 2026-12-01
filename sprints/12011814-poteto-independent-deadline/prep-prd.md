# Bug PrepPRD：Poteto 独立验收超时遗留 pending

## 症状

GitHub job 的硬超时为 12 分钟，但候选等待最多 4 分 45 秒，独立验收又最多等待 10 分钟。job 可能在脚本写回终态前被杀，导致当前 HEAD 的 `poteto/independent-e2e-v1` 长期停在 pending。

## 根因假设

候选等待和独立验收轮询各自拥有独立重试上限，没有共享一个早于 CI 硬超时耗尽的绝对 deadline。

## 关联上下文

- 相关能力：Poteto 合并准入独立验收
- 相关 Issue：未发现直接重复项；相关健壮性 Issue 为 `0023a957-7b0e-48e3-8dc2-7a7a6f032c34`
- 相关历史决策：未匹配到额外决策

## 修法

仅修改 `scripts/ci/poteto-merge-gate.mjs`，允许向独立路径注入 `now` 和 `deadlineMs`，并让候选等待与 QA 轮询共享同一绝对 deadline。预算耗尽进入现有错误终态写回路径，不改变成功、错 HEAD、签名或普通候选核验规则。

## Regression Test 计划

在 `scripts/ci/__tests__/basic-poteto-merge-gate.test.mjs` 通过公共入口注入假时钟与 wait，模拟总预算在两个等待阶段间耗尽，断言 exact HEAD 的状态序列由 pending 收敛到 error，且不执行外部等待。

## 验收标准

- [ ] 独立验收等待超出总预算后，当前 HEAD 收到明确失败终态且不遗留 pending

