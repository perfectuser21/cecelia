# Cecelia Monorepo

@docs/current/README.md
@.agent-knowledge/brain.md
@.agent-knowledge/dev.md


编程入口见 [团队 /dev](../docs/current/DEV_PIPELINE.md)。

---

## 仓库结构

```
cecelia/
├── packages/
│   ├── brain/          # Brain 后端（调度/决策/保护，端口 5221）
│   ├── quality/        # QA 基础设施
│   └── workflows/      # Agent 协议 + N8N 配置
├── apps/
│   ├── api/            # 前端 API 层（Workspace Core）
│   └── dashboard/      # React UI（Workspace Dashboard）
├── scripts/            # 共享脚本（开发工具、一致性检查、部署等）
├── DEFINITION.md       # Cecelia 系统定义（SSOT）
└── docker-compose.yml  # 开发环境
```

---

## 1. 绝对事实来源（SSOT）

唯一事实来源是代码本身：
- `packages/brain/src/server.js`（PORT、Brain 入口）
- `packages/brain/src/tick.js`（TICK_LOOP_INTERVAL_MS / TICK_INTERVAL_MINUTES）
- `packages/brain/src/thalamus.js`（ACTION_WHITELIST）
- `packages/brain/src/task-router.js`（LOCATION_MAP）
- `packages/brain/package.json`（version）
- `packages/brain/src/selfcheck.js`（EXPECTED_SCHEMA_VERSION）

不允许"凭记忆""猜测""从旧文档引用"。

---

## 2. Brain 一致性

交付时核对 DEFINITION.md 与代码事实，并确保 Brain 版本同步。检查命令见硬规则。

---

## 3. 边界规则

### packages/brain（Brain 后端）
- 数据库、业务逻辑、API 端点、调度、决策
- 不做界面、不做可视化

### apps/（Workspace 前端）
- React 组件、页面、样式、用户交互
- API 调用层

### scripts/dev（开发工具）
- 实际绑定的写入守卫、worktree、隔离回归；由主 CI scripts 组件验证
- Skills 正文由 zenithjoy-skills 中心仓维护

### packages/workflows（Agent 协议）
- Agent 配置与 N8N 工作流

---

## 4. 架构

```
Brain (Node.js, port 5221)
+ Tick Loop (5s loop / 5min execute)
+ PostgreSQL (cecelia)
+ 外部执行者（编程使用 Codex）
```

---

## 5. 提交规则

- 每个提交对应一个 Task
- Version bump 遵循 semver
- 面向 main 的 PR 由 `.github/workflows/ci.yml` 统一检查。合并前核对“源码保底通过”，开发工具回归见 scripts 组件。
- 按需验证和合并后的发布条件见 `docs/current/CI_PIPELINE.md`。

---

## 6. 禁止事项

- 不允许"估计" tick / action 数量
- 不允许编造架构
- 不允许引用旧路径（cecelia/core/brain → 现在是 packages/brain）

---

## 硬规则摘要

> 正本为 `packages/workflows/KERNEL_CONTEXT.md`，修改后同步两份镜像，用 `bash scripts/check-agents-rules-sync.sh` 校验。

<!-- HARD_RULES:BEGIN -->
### 语言
1. 所有输出必须使用简体中文，禁止日语、韩语或其他语言。

### 分支与提交
2. 绝对禁止 `git push origin main`。
3. 绝对禁止在 main 分支上 `git add` / `git commit`。
4. 分支策略：`cp-*` / `feature/*` 分支开发 → PR → main，不允许绕过。
5. push 后必须等待 CI 完成，禁止用 `gh pr merge --admin` 绕过 CI 检查。
6. commit message 遵循 Conventional Commits 格式（feat/fix/docs/chore/test/refactor/build/ci/style/perf/revert）。

### 危险操作确认
7. 网络配置变更、分区操作、`docker rm -f` 生产容器、数据库 schema 直改、`ufw deny 22` 等危险操作，必须先告知风险并获得明确确认后才能执行。
   决策 6dc20a13 已长期明确授权标准蓝绿流程替换 Brain 生产容器，无须逐次确认。仅限已获完整交付授权的 Cecelia 常规发布，须通过 P-Stack 独验和 CI，且该流程须在替换前确认备用容器健康、在途任务已排空、自动回滚可用。缺任一条件不得切换。原单明确限制优先，授权不含手动强删、其他危险操作或外发。

### Brain 一致性
8. 用 `node scripts/facts-check.mjs` 核对代码与声明的事实。
9. 用 `bash scripts/check-version-sync.sh` 检查版本同步。事实或版本不一致时不得交付。
10. 不允许凭记忆或猜测编造架构、引用已废弃的旧路径。

### 任务追踪
11. 编程只用 P-Stack，禁止叠加其他编程流程。原负责人通过团队 `/dev` 读取固定版本的 Poteto Mode，按适用的原版 PLAY 执行，按 Babysit 和 Shipping 跟进至授权的交付结果。
    Skill 研发及其专用脚本走 00 系列，无需另走 `/dev`。按用途区分，混合任务中仅通用程序改动（如共享 Runner、Brain）走 P-Stack。
12. 任务生命周期状态通过 Brain API（`localhost:5221`）管理，不使用临时 ad-hoc 状态记录。

### 业务回归
13. 业务回归必须调用真实生产实现或入口，禁止复制实现自证。
14. 缺陷回归须接入当前必需 CI。关键缺陷须证明业务断言能捕获故障，导入失败或未收集不算。功能仍在用时不得删其回归。功能退役须核实现行消费者并同步处置专属测试，保留历史数据兼容保障。

### 验收标准
15. 功能验收必须验证真实产出效果（视频用 ffprobe、数据写入查记录）；明确必需门禁、告警、按需检查及尚未核验机制，不得把文件存在、模拟边界通过或一次 CI 绿灯当作真实业务验收。

### 凭据管理
16. API Key / Token / 密钥等凭据一律不提交进 git；`.gitignore` 必须排除 `.env` / `*.key` / `*.pem` 等敏感文件模式。
<!-- HARD_RULES:END -->
