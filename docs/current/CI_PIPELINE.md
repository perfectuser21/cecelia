---
id: current-ci-pipeline
version: 3.7.0
updated: 2026-12-28
authority: CURRENT_STATE
---

# Cecelia CI

实际命令以 `.github/workflows/` 和 `scripts/ci/run-basic-check.mjs` 为准。下列本地命令使用与 CI 一致的 Node.js 22。

## PR 与 main

面向 main 的 PR 由 [ci.yml](../../.github/workflows/ci.yml) 统一检查。新建、更新提交、重新打开、转为待评审或改目标分支时，源码检查覆盖固定组件。仅编辑标题或正文时，带 `metadata-` 前缀的结果不能替代源码检查。

main 分支保护和规则集要求 GitHub Actions 的 **源码保底通过**，且分支须跟上基线。下表列作业定义。实际执行项取决于事件、条件和矩阵展开，排队与取消策略见工作流的 `concurrency`。

| job | 实际责任 |
|---|---|
| security | 扫描凭据，审计运行依赖 high 和全部依赖 critical 漏洞 |
| checks | 按矩阵执行 Brain 单测分片、集成测试、镜像构建、Ops 和 scripts。PR 与 push 的 scripts 作业还核对基线与候选间的 Brain 源码版本递增 |
| runtime-integration | 验证机器接入、产品授权与候选登记的真实 PG 行为、Commander 执行和故障恢复 |
| codeql | 分析 Actions、JS/TS 和 Python。每周定时事件单独运行这一组 |
| ci-passed | 仅在 `security`、`checks`、`runtime-integration`、`codeql` 全部成功时给出“源码保底通过” |
| foundation-release-verification | 仅在 main 按需触发且开启正式发布验证时，汇总通过后核验已登记范围 |
| brain-deploy | 仅在 main push 且汇总通过后核对 Brain 与 Director 的现役输入，按需发布并保留预检报告 |

[结果门](../../scripts/ci/check-basic-results.mjs)拒绝缺项、多项和任何非成功结果。PR 通过只能证明源码检查通过。发布是否执行及目标版本须另查发布作业与线上回执。

## 主线排队与回退

main 的 push 和按需运行按 `github.run_id` 分开检查。只有 main push 自己的“源码保底通过”成功后，`brain-deploy` 才会进入 `ci-refs/heads/main`。它沿用旧工作流的组名、`queue: max` 和禁止取消的设置，与切换前在途的整条工作流互斥。发布作业覆盖 Brain、Director 和报告留存，服务端仍在发布锁内复核版本。

检查完成顺序可能反转。拿到队列位置后只发布本次 SHA。预检沿主线第一父提交检查迁移，允许按文件名顺序追加，拒绝删除、改写和倒序插入。强制发布同样核对顺序。现役已领先、分叉或顺序不明时，旧运行失败并留证，不能借用后继的成功回执。HTTP 202 后只轮询，409 后仅在现役仍为已核对的基线时允许有限重发。回滚中继续观察，已回滚则失败。重复提交仍须核对原生收据、健康、业务读回和 Director，宿主安装另验。

回退时先停止接收新发布，逐一核对排队、运行中和服务端尚未结算的请求与回执。确认在途工作已结束后，将 main 工作流恢复到同名串行组并同时移除作业级锁。保留 max 队列和禁止取消，避免同一运行重复占锁。

## 实际组件边界

- Brain 单测、PG 集成、HTTP 生命周期和镜像构建各有独立入口。镜像检查验证构建、原生包导入及受限子进程的完成和取消。
- [组件入口](../../scripts/ci/run-basic-check.mjs)的 `scripts` 会运行 Brain lint、MCP Director 指定测试和共享前端导航测试，并检查 CI 行为、开发工具、事实、版本、迁移编号和技能所有权。
- PWA 升级与 Dashboard 全量构建已退出 PR 矩阵。按需执行 `node scripts/ci/run-basic-check.mjs dashboard`，依次测试共享前端、测试并构建 Dashboard。夜间另验 captures schema。
- MCP 没有独立矩阵项。按需单测用 `node scripts/ci/run-basic-check.mjs mcp`，PG 合同用 `npm run test:pg -w packages/mcp-readonly`，须使用专用测试库。
- 本地 [QuickCheck](../../scripts/quickcheck.sh) 按变更路径选择准备命令，失败会阻止推送。完整检查范围以 GitHub 工作流为准。

## 主线快照与历史兼容

`implementation-impact.yml` 在 main push 或 main 按需运行时调用 `packages/brain/src/f1-authority-source/main-snapshot.js`，上传与提交 SHA 对应的 `implementation-snapshot-<SHA>`。该工作流独立于 PR 汇总，不授予发布资格。

历史输入与快照验证仍使用 `scripts/ci/implementation-infra-inputs.mjs` 和 `scripts/ci/implementation-main-snapshot.mjs`。后者还作为来源登记在 `.implementation-source-relations.json`。旧工厂来源恢复明确返回 410。按需执行 `node scripts/ci/run-legacy-checks.mjs` 核验来源与验证上下文，执行 `node --test scripts/ci/__tests__/implementation-{infra-artifact,factory-retirement}.test.mjs` 核验历史产物和退役拒绝。

## 深度回归与监控

| workflow | 触发 | 实际用途 |
|---|---|---|
| nightly-regression.yml | 每天北京时间03:00及按需 | 运行数据库回归、captures schema 和隔离启动器测试。另启动 Brain 镜像连接专用 PG，运行 Map Manifest 正例 |
| heartbeat-sentinel.yml | 每30分钟及按需 | 探测生产健康，检查 main 最新定时深度回归的创建时间和未完成时长。超限告警，恢复后收口。回归成败另查夜间作业 |

夜间使用独立测试库，Commander 审计另用专用 scratch。夜间作业失败由工作流单独报障。健康哨兵允许已结束的失败运行通过时效检查，不能据此判定回归成功。隔离容器的 `real-env-smoke` 未验证手机真机或生产账号。

## 使用边界

数据库测试只连接本轮拥有的本机 scratch 或 CI 服务。正式发布由 [发布入口](../../scripts/ci/run-brain-deploy.sh) 根据目标 SHA 和预检结果决定是否切换。核对发布作业的预检报告、实际运行版本和业务回执。隔离验收不能证明外部模型或生产账号已执行。

每日数据库备份沿用现有Mac定时入口，经15432 SSH隧道读取美国宿主PG。运行真身为Git内 `scripts/ops/backup-cecelia-studio.mjs`，现场入口指向固定提交副本。新archive解析与双端SHA成功后，仅回收14天外、Mac同SHA的远端副本；保留Mac全部历史和回执，未知身份或并发冲突保全原件。该规则防止共享数据卷被每日远端副本持续占满；不新增CI工作流或定时任务。archive解析和文件同字节校验不等于已做真实数据库恢复演练。

## 本地验证示例

```bash
npm ci --ignore-scripts
node scripts/ci/run-basic-check.mjs scripts
node scripts/ci/run-basic-check.mjs dashboard
node scripts/ci/run-basic-check.mjs brain-unit 1
```

### 纯测试变更的发布认证

在已提交的干净候选上，现有 `node scripts/facts-check.mjs` 会核对测试认证摘要。它只读 Git 树，不授权跳过发布。发现漂移时，由本次 P-Stack 执行者在当前 PR 内复核，无需另开审批或单独发版。

1. 用 `git log -1 -- scripts/ci/brain-deploy-certification.json` 找到上次认证，确认其测试摘要与当时的树匹配。比较此后至提示中 HEAD 的全部差异，包括合入的主线。历史不全或来源不明时保留全量部署。
2. 对照预检中的 TESTS，核实四个文件仍由必需 scripts 检查执行。检查镜像、宿主挂载、动态读文件、发布脚本、Director 和工作流是否开始使用这些测试内容。若有新依赖或无法确认，保留旧摘要并走全量部署。
3. 仅在本次已有需要全量部署的改动且复核通过时，将候选摘要写入同一 PR 的 `scripts/ci/brain-deploy-certification.json` 的 `test_consumer_tree_sha256`，保留其他字段，提交后重跑事实检查并在 PR 说明复核范围。候选或基线变化时复核新增差异。纯测试 PR 不更新证书。

证书变更本身走全量发布。后续仅四个文件范围内的变更，仍须现役与目标证书一致、其余树完全相同、主线检查通过，并取得两次稳定的原生业务和健康回执。
