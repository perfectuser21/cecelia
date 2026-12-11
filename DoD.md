# Notion 下单触发 M4 小白 B 站只读核验

Task: ad5fa1a0-89f0-48fa-9368-77277a580332
GP-Anchor: none(infra)

- [x] 英文 Tasks 的唯一授权页进入 B 站只读入单，错误页面被拒，原页接管回执带同一任务编号。
  Test: manual:cd packages/brain && npx --no-install vitest run src/__tests__/notion-push-sync.test.js src/__tests__/notion-leadgen-dispatch.test.js
- [x] 隔离 PostgreSQL 证明同一 Notion 页面并发只建一单。固定 worker 执行一次，同一清单对账 Activity 与播放 Step，再将运行编号和摘要回写原页。
  Test: manual:cd packages/brain && npx --no-install vitest run --config vitest.integration.config.js src/__tests__/integration/workflow-foundation.pg.integration.test.js

# Notion → Brain → Agent API Skill 文档与验收映射

Task: 48c9fce7-7f8b-4f1f-80fa-4268c5e3b9be

- [x] 英文任务标记、正文、租户和固定版本入站；无效标记或配置阻塞，后台异步执行且不重复领取。
  Test: manual:cd packages/brain && npx --no-install vitest run src/__tests__/notion-agent-api-intake.test.js src/__tests__/agent-api-skill-scheduler.test.js
- [x] 执行器校验登记身份和技能包，记录运行结果及失败状态；运行页投影保留来源与输出。
  Test: manual:cd packages/brain && npx --no-install vitest run src/lib/agent-api-skill-runner.test.js src/lib/agent-skill-bundle-part-1.test.js src/lib/agent-skill-bundle-part-2.test.js src/__tests__/task-run-notion-projection.test.js
- [x] 离线发布器只接受可信提交并生成可校验的包，拒绝不安全输入和篡改。
  Test: manual:cd packages/brain && npx --no-install vitest run scripts/agent-skill-bundle/publish-part-1.test.js scripts/agent-skill-bundle/publish-part-2.test.js scripts/agent-skill-bundle/publish-part-3.test.js scripts/agent-skill-bundle/publish-part-4.test.js
- [x] 隔离 PostgreSQL 验证并发入站、领取、运行账本、终态交付恢复和模拟 Notion 投影的幂等行为。
  Test: manual:cd packages/brain && npx --no-install vitest run --config vitest.integration.config.js src/__tests__/integration/notion-agent-api-intake.pg.integration.test.js src/__tests__/integration/agent-api-skill-claim.pg.integration.test.js src/__tests__/integration/agent-api-skill-lease-reaper.pg.integration.test.js src/__tests__/integration/notion-agent-skill-e2e.pg.integration.test.js src/__tests__/integration/agent-api-skill-delivery.pg.integration.test.js src/__tests__/integration/task-run-projection-race.pg.integration.test.js

真实 Notion 生产链另行验收，以上隔离测试不代表已上线或生产验收完成。
