# 受管画布编码运行退出对账

Task: adc32821-29a2-4d38-b76c-4212d1fe3058
GP-Anchor: none(infra)

- [x] 同一任务和运行的认证回执明确非零退出时记失败，保留原运行与认领身份；未知、运行中、零退出及身份不符不改变状态。
  Test: manual:cd packages/brain && npx --no-install vitest run src/lib/__tests__/managed-coding-exit-reconcile.test.js
- [x] scratch PostgreSQL 中并发回收只提交一次，核验期间运行改变时不会终结原运行或当前任务。
  Test: manual:cd packages/brain && npx --no-install vitest run --config ../../scripts/ci/deep-integration.config.mjs src/__tests__/integration/managed-coding-exit-reconcile.pg.integration.test.js
- [x] 定时任务轮转扫描，不因前面尚未确认的运行阻塞后续任务。
  Test: manual:cd packages/brain && npx --no-install vitest run src/lib/__tests__/managed-coding-exit-reconcile.test.js src/__tests__/scheduler-completion-loop.test.js
