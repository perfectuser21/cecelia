# Sprint 07180825 测试结构

> 这是历史 Sprint 记录。现役检查见 [CI 指引](../../../docs/current/CI_PIPELINE.md)。

## 当时的主测试文件

- `packages/brain/src/__tests__/codex-test-gen-description.test.js`
  - TDD Red/Green 测试（B-1 到 B-4 + vitest 关键词）

## 回归测试文件（既有）

- `packages/brain/src/__tests__/codex-test-gen.test.js`
  - 黑名单过滤、去重逻辑（INV-7、INV-8）

- `tests/regression/07172225-codex-pool-activation/codex-test-gen.test.ts`
  - codex 池激活回归

## 修补脚本

- `sprints/07180825-codex-gen-description-fix/repair-blocked-tasks.js`
  - 修复 5 个历史 blocked 任务（一次性，幂等）
