# 现有 Workflow 底座接入 Agents API

Task: cf096247-0846-4dec-97f6-b0000fec0a2d
GP-Anchor: none(infra)

- [x] 已发布 Workflow 可固定选择 API 执行器与冻结 Skill，未发布、漂移和不支持的设备资源被拒绝。
  Test: manual:cd packages/brain && npx --no-install vitest run src/workflow-foundation/contracts.test.js src/orchestrator/__tests__/foundation-worker.test.js
- [x] API Worker 读取冻结文件，保留任务身份，处理超时、撤权和会话清理；旧执行器与权限边界保留。
  Test: manual:node --test packages/brain/scripts/commander-workflow/__tests__/agents-workflow-parent.node.mjs packages/brain/scripts/commander-workflow/__tests__/codex-workflow-parent.node.mjs
- [x] 运行记录关联已核对的 Notion 来源页；任务页面晚到、失效和并发变化时可重投且不会重复建页。
  Test: manual:cd packages/brain && DB_HOST=/tmp DB_PORT=5432 DB_NAME=cecelia_scratch DB_USER=cecelia npx --no-install vitest run --config vitest.integration.config.js src/__tests__/integration/foundation-task-run-late-page.pg.integration.test.js
- [x] 运行记录展示同一次底座运行的摘要、交件和证据，并过滤敏感字段及拒绝错绑。
  Test: manual:cd packages/brain && npx --no-install vitest run src/__tests__/task-run-notion-projection.test.js
- [x] 隔离数据库从 Notion 入口经 Node Worker、DBOS 和 API 完成冻结 Skill 运行，交件与运行记录一致。
  Test: manual:cd packages/brain && DB_HOST=/tmp DB_PORT=5432 DB_NAME=cecelia_scratch DB_USER=cecelia npx --no-install vitest run --config vitest.integration.config.js src/__tests__/integration/workflow-foundation.pg.integration.test.js -t 'Notion 入口经真实底座'
- [x] 同一批成功与拒绝运行经过正式推送函数，校验建页请求、任务关系、结果正文读回及同步时间。仅模拟 Notion 网络和模型。
  Test: manual:cd packages/brain && DB_HOST=/tmp DB_PORT=5432 DB_NAME=cecelia_scratch DB_USER=cecelia npx --no-install vitest run --config vitest.integration.config.js src/__tests__/integration/workflow-foundation.pg.integration.test.js -t 'Notion 入口经 API Activity'
- [ ] 真实 Notion 任务通过 Brain 派发 API Worker、加载 Skill，并将成功与失败运行关联回填 Notion。
  Test: manual:cd packages/brain && npx --no-install vitest run src/__tests__/notion-push-sync.test.js src/__tests__/notion-leadgen-dispatch.test.js
  生产验收还需从 Notion 创建任务，读回 Brain 任务、运行记录和 Notion 对应页面。
