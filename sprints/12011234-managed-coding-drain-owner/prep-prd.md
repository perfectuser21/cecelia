# Bug PrepPRD：受管编码派单丢失外部执行归属

## 症状

生产 Brain 排空时，已有 Mac Worker `running` 回执的编码任务因 `executor_kind` 为空被判为 `execution_owner_unknown`，从而阻塞发布。

## 根因假设

`triggerManagedCodingWorker` 在主机授权后通过任务类型注册表写执行归属。`codex_dev` 没有该注册值，写入 `undefined` 触发数据库约束；通用写入助手吞掉错误，派单仍调用远端。

## 关联上下文

- 相关能力：Brain 受管 Poteto 编码派单与发布排空
- 相关生产任务：`7ff4e02a-0e69-4a16-ae94-5ce81a70689f`
- 固定 PLAY：`bug-fix@2f87c854fe3e2fcda44ca86b46ede35aad3c46b7`

## 修法

在受管编码派单的 `beforeStart` 边界持久化固定的 `external-worker`，并让该写入失败直接阻止远端调用。其他派单路径、排空判断和失败处理保持不变。

## Regression Test 计划

通过 `triggerCeceliaRun` 真实派单入口验证写入发生在远端调用前；注入数据库写入失败验证远端零调用；通过真实 drain 入口验证已关联的 `external-worker` 编码任务不阻塞排空。

## 验收标准

- [ ] failing test 先 commit
- [ ] 修复代码让 test 变绿
- [ ] 回归守卫已亲眼报红
- [ ] CI 全绿
- [ ] Team6 在现役 Brain 和 Mac 完成独立端到端验收
