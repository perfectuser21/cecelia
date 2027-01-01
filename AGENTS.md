# Cecelia — Agent Knowledge Root

> **读这个文件的人**：你是一个正在操作 Cecelia 系统的 AI Agent。
> 这里是入口地图，告诉你 Cecelia 是什么、能做什么、去哪找细节。
> 保持这个文件 ≤500 token。细节在下钻文件里，不要堆在这里。

---

## Cecelia 是什么

**Cecelia = 24/7 自主运行的 AI 管家系统**

```
Cecelia = Brain (Node.js, port 5221)
        + Tick Loop（每 5s 检查，每 2min 执行一次 tick）
        + 三层大脑（L0 脑干 / L1 丘脑 / L2 皮层）
        + PostgreSQL（数据存储）
        + Skills 外部能力库（数量见 Brain API /api/brain/skills/count）
```

Cecelia **自己不干活**，只负责决策和调度，召唤外部 Agent 执行具体任务。

---

## 启动 / 运行

```bash
# Brain 启动
cd packages/brain && node src/server.js

# 健康检查
curl localhost:5221/api/brain/health

# 查看系统状态
curl localhost:5221/api/brain/status/full

# 手动触发 tick
curl -X POST localhost:5221/api/brain/tick
```

---

## 模块地图

| 模块 | 路径 | 职责 | 详情 |
|------|------|------|------|
| Brain | `packages/brain/` | 核心调度、决策、保护 | → [brain/AGENTS.md](.agent-knowledge/brain.md) |
| 公共 Activity Runner + Commander | `packages/brain/src/orchestrator/` | 固定 Activity 顺序、独立判定、状态路由与记录；旧 Kernel 新运行入口已退役 | → [KERNEL_HARNESS_MAP.md](docs/current/KERNEL_HARNESS_MAP.md) |
| 开发工具 | `scripts/dev/` | 写入守卫、worktree 与回归 | → [开发工具说明](.agent-knowledge/dev.md) |
| CI 与发布 | [.github/workflows/ci.yml](.github/workflows/ci.yml) | [必需检查、按需验证与发布回读](docs/current/CI_PIPELINE.md) |
| Apps | `apps/dashboard/` | React 前端界面 port 5211 | — |
| 团队技能 | [.skills-source.json](.skills-source.json) | 固定发行 | [编程入口](docs/current/DEV_PIPELINE.md) |

---

---

## 实时状态（动态）

Cecelia 的当前运行状态不在本文件里，通过 API 实时查询：

```bash
# 队列状态、告警、Tick 状态
curl localhost:5221/api/brain/status/full

# 当前警觉等级
curl localhost:5221/api/brain/alertness
```

---

## 禁止操作

- 不要直接 push 到 `main`，通用程序变更走 `/dev`
- 不要修改 `packages/brain/src/` 而不更新 `DEFINITION.md` 中的版本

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

## 技能维护源

技能正文与参考资料只在 `perfectuser21/zenithjoy-skills` 维护。本仓 `.skills-source.json` 固定版本；首次使用运行 `bash scripts/ensure-skills-source.sh`（还原并验证），原路径为生成文件。修改技能应改中心仓后更新本仓版本引用，禁止把正文重新提交到本仓。运行实现仍在本仓。
