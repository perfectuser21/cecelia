# Bug PrepPRD：Toonflow 文案混剪受保护候选无法自动交付

## 症状

原产品任务 `f8200cb1-4337-4c5f-b195-84318f51aced` 的 PR #131 已绑定固定 base、branch、HEAD 和原受管 owner，但正式候选登记入口读取真实 GitHub compare 后，因为 53 个变更中包含 3 个历史受保护路径而返回 `TOONFLOW_CODING_PROTECTED_PATH`，无法进入现有 central Toonflow QA。

## 根因假设

提交 `9a6482b496fc9db1ff65ef3ffa26d4b33a5412d0` 引入的普通候选守卫把所有历史 Canvas/Bootstrap 候选路径汇成一个永久拒绝集合，只表达“普通路径允许”和“受保护路径拒绝”，没有表达“Brain 中央策略已预先授权的精确受保护候选”。central QA 仍正确地只选择 `toonflow_managed_coding`，问题发生在候选登记之前。

## 关联上下文

- 原产品任务：`f8200cb1-4337-4c5f-b195-84318f51aced`
- 修复任务：`75d6b532-0b25-4d39-81a1-24159aa8985b`
- 候选身份：base `30afc6023ed9e06ee9b7041ab5167398e429bb7b`，HEAD `de6bf26991226ca244e1c8259c6da5dff6538773`，tree `6de3eee98c30d4213bd38a582e374bc025c1d3c4`
- 真实 compare：ahead 2、behind 0、53 个文件；受保护交集为 `apps/server/src/router.ts`、`apps/server/src/utils/multiTenant/runtime.ts`、`apps/server/src/utils/plugins/trustedNodeInitialization.test.ts`
- GP-Anchor：本仓库无 `product-map/generated/product-map.json`，跳过

## 修法

在 Brain 代码内新增经评审、只读且字段严格校验的 Toonflow protected-delivery policy，固定原任务、repo、managed scope、branch、base、完整 HEAD、tree、53 个产品路径和 3 个受保护路径。正式候选登记只从真实 GitHub compare 读取全部变更路径，并核对 rename/copy 两端；仅在任务、运行路由、owner 和候选身份均与 policy 一致且无 `.github` 或越界路径时允许沿原 `toonflow_managed_coding` 路由继续。默认普通路径与所有未登记受保护候选继续按原规则拒绝，不修改原任务归属，不新增 map scope。

## Regression Test 计划

先扩展现有真实 PostgreSQL 路由集成用例，经正式任务 PATCH 入口提交 #131 候选并使用真实 compare 形状，证明当前代码以 `TOONFLOW_CODING_PROTECTED_PATH` 报红。再覆盖未登记范围、额外 `.github`、rename/copy 两端越界、伪自报路径、HEAD/base/owner/task/branch 漂移；保留普通路径守卫。修复后同一正例可登记，并由现有 central Toonflow QA selector 识别。

## 验收标准

- [ ] failing test 先 commit（commit-1）
- [ ] 修复代码让 test 变绿（commit-2）
- [ ] 正反例守卫 proven-to-fire，隔离破坏策略或实现时业务断言报红
- [ ] central QA 继续使用 `toonflow_managed_coding`，缺独立 QA、可信 CI 或签名仍不能合并
- [ ] Brain 版本与 `DEFINITION.md` 同步，DevGate 与必需 CI 全绿
- [ ] 原 Toonflow #131 在同一 HEAD 上完成独立验真后才解除阻塞
