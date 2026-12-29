---
id: current-docs-readme
version: 2.2.12
created: 2026-03-10
updated: 2026-12-30
---

# Cecelia 文档路由表

---

## 核心系统状态（实时）

| 查什么 | 去哪查 | 方式 |
|--------|--------|------|
| 当前 OKR + 活跃任务 + 近期 PR | `curl localhost:5221/api/brain/context` | API |
| OKR 树（objectives → KRs） | `curl localhost:5221/api/brain/okr/current` | API |
| 进行中任务 | `curl "localhost:5221/api/brain/tasks?status=in_progress&limit=10"` | API |
| 有效决策 | `curl "localhost:5221/api/brain/decisions?status=active"` | API |

---

## 文档路由：查在哪

| 内容类型 | 位置 | 说明 |
|----------|------|------|
| 整体架构、子系统关系 | `docs/current/SYSTEM_MAP.md` | 历史架构来源；现役运行入口查 `AGENTS.md`，版本与状态查 Brain API |
| 公共活动执行器与历史 Kernel | `docs/current/KERNEL_HARNESS_MAP.md` | 受保护的工作流与旧执行记录 |
| **术语对照表**（价值流/能力/主干活动/特性/使能项/验收标准…） | `packages/workflows/KERNEL_CONTEXT.md` | 决策 a340f100 正本，对话/UI/文档统一用词 |
| CI 最低保障与独立回归 | `docs/current/CI_PIPELINE.md` | 源码 CI、深度回归、发布/运维与历史诊断边界；保护规则另查 GitHub |
| 编程与交付 | [团队 /dev](DEV_PIPELINE.md) | 固定版 P-Stack |
| 架构审查结果 | `docs/arch-reviews/YYYY-MM-DD.md` | 最新：2026-08-14 04:00 UTC，CRITICAL（12 高/18 中；当前 review 已恢复单执行，但 run-id/heartbeat/CRITICAL callback 仍无权威终态；staging hard-off 继续运行 Promotion，DB_HOST 与持久化源漂移，schema parity、Controller lease、调度测试与 nightly/release 仍未闭合） |
| 操作手册（技能/功能） | `docs/instruction-book/` | 用户/AI 操作参考 |
| 已知缺口 | `docs/gaps/` | 记录未覆盖区域 |
| 历史文档 | `docs/archive/` | 不读，已过期 |

任务及验收记录写回 Brain 原单，决策写入 `POST /api/brain/strategic-decisions`。文档修改同样遵守分支保护和 CI。
