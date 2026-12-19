# Cecelia 独立验收运行依赖

Task: b2d409a0-76f5-4436-a236-468cd5a07cc6
GP-Anchor: none(infra)

- [x] 正式入口 python3 packages/brain/scripts/fleet-worker/poteto-qa-release.py stage <revision> <repo> <output> --npm-cache <cache> --brain-image <image-id> 经过 main() 解析、组装并校验发行包，向安装器仅请求只读验包，核对本机镜像身份、平台、基础镜像与工作区锁文件，两层 Cecelia 清单仅变更镜像。默认保持原行为。
  Test: manual:cd packages/brain && npx --no-install vitest run scripts/fleet-worker/poteto-qa-release.test.js scripts/fleet-worker/poteto-qa-probe.test.js scripts/fleet-worker/poteto-qa-cases.test.js
- [x] 从固定提交构建 Brain 运行依赖，隔离容器从 /workspace 完整 Git 归档加载 runOpsNotionPush。
  Test: manual:bash packages/brain/scripts/fleet-worker/build-qa-brain-image.sh "$(git rev-parse HEAD)"
- [x] 同镜像、同输入运行两个完整归档，检查成功和失败记录的状态、任务与运行编号、原页关联及读回正文。主线缺少关系及结果，#7267 两者齐全。运行异常不得作为主线的业务差异。
  Test: manual:bash packages/brain/scripts/fleet-worker/verify-qa-brain-image.sh "$IMAGE" 324480f3d0c714d73a3231e46854d68785772a7b 5c4aaa2efb920edfc8e8a69637c76f96fa6838c2
  Test: manual:node --test scripts/ci/__tests__/basic-qa-brain-image.test.mjs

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
- [x] 成功与拒绝运行经调度任务 ops-notion-push 的 runOpsNotionPush(pool) 入口推送。建页后正文中断，再次同步须复用原页，读回 TaskId、RunId、原任务关联与结果正文并核对同步时间。隔离库模拟 Notion 网络和模型。
  Test: manual:cd packages/brain && DB_HOST=/tmp DB_PORT=5432 DB_NAME=cecelia_scratch DB_USER=cecelia npx --no-install vitest run --config vitest.integration.config.js src/__tests__/integration/workflow-foundation.pg.integration.test.js -t 'Notion 入口经 API Activity'
- [ ] 真实 Notion 任务通过 Brain 派发 API Worker、加载 Skill，并将成功与失败运行关联回填 Notion。
  Test: manual:cd packages/brain && npx --no-install vitest run src/__tests__/notion-push-sync.test.js src/__tests__/notion-leadgen-dispatch.test.js
  生产验收还需从 Notion 创建任务，读回 Brain 任务、运行记录和 Notion 对应页面。

# 受管画布编码运行退出对账

Task: adc32821-29a2-4d38-b76c-4212d1fe3058
GP-Anchor: none(infra)

- [x] 同一任务和运行的认证回执明确非零退出时记失败，保留原运行与认领身份；未知、运行中、零退出及身份不符不改变状态。
  Test: manual:cd packages/brain && npx --no-install vitest run src/lib/__tests__/managed-coding-exit-reconcile.test.js
- [x] scratch PostgreSQL 中并发回收只提交一次，核验期间运行改变时不会终结原运行或当前任务。
  Test: manual:cd packages/brain && npx --no-install vitest run --config ../../scripts/ci/deep-integration.config.mjs src/__tests__/integration/managed-coding-exit-reconcile.pg.integration.test.js
- [x] 定时任务轮转扫描，不因前面尚未确认的运行阻塞后续任务。
  Test: manual:cd packages/brain && npx --no-install vitest run src/lib/__tests__/managed-coding-exit-reconcile.test.js src/__tests__/scheduler-completion-loop.test.js
