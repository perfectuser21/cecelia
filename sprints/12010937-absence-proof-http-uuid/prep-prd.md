# Bug PrepPRD：修复 absence-proof HTTP 路由 UUID 校验崩溃

## 症状

Mac Fleet Worker 对有效 `POST /harness/attempts/:attemptId/absence-proof` 返回 500，stderr 为 `UUID_PATTERN is not defined`。

## 根因假设

新路由在请求边界引用了本文件未定义的 `UUID_PATTERN`，因此尚未执行冻结租约校验与 absence probe 就抛出 `ReferenceError`。

## 关联上下文

- 相关流程：Identityless parent-terminal 历史清理证明
- 相关 Issue：生产 E2E `619bda9c-c62d-4d90-bed3-06b93ba2bca0`
- 相关历史任务：`dd390ac1-1087-4987-a01c-f50c92f33856`
- 相关历史决策：未匹配到现有 decision

## 修法

只修改 `packages/brain/scripts/fleet-worker/fleet-worker.cjs` 的 UUID 校验，复用文件内可靠校验或增加局部常量，不重构；同步 Brain 版本到 `1.445.368`。

## Regression Test 计划

扩展 `attempt-absence-proof.test.js`，启动真实 `createFleetWorkerServer`，以有效 UUID、nonce 和冻结租约 POST，断言 200 且 HMAC 回执可独立验证；同时断言无效 UUID 或失败输入不会调用 absence probe。先在基线运行并保存 500/`UUID_PATTERN is not defined` 的红灯，再做生产修复。

## 验收标准

- [ ] failing test 先 commit（commit-1）
- [ ] 修复代码让 test 变绿（commit-2）
- [ ] 已为本 bug 配 proven-to-fire 守卫（亲眼看它报红过一次）
- [ ] 无效输入无写
- [ ] 版本同步为 1.445.368
- [ ] CI 全绿且唯一 PR 在真实 HEAD 审查后合并

## 范围

- 不发布生产
- 不改清理协议，不重构 Fleet Worker
