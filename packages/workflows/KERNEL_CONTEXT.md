# KERNEL_CONTEXT — 硬规则正本（Kernel 唯一权威来源）

> **角色定义**：本文件是 Cecelia 系统硬规则（Hard Rules）的**唯一正本**（SSOT）。
> AGENTS.md 和 `.claude/CLAUDE.md` 里的同名 section 均为**镜像副本**，须与本文件逐字一致。
> 校验工具：`scripts/check-agents-rules-sync.sh`（三方对账，任一不等 exit 1）。
>
> **禁止直接修改镜像**：改动须以本文件为准，同步写入所有镜像副本。

---

## 硬规则摘要（Hard Rules Summary）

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
11. 编程只用 P-Stack。原负责人通过团队 `/dev` 读取固定版本的 Poteto Mode，按适用的原版 PLAY 执行，按 Babysit 和 Shipping 跟进至授权的交付结果。
12. 任务生命周期状态通过 Brain API（`localhost:5221`）管理，不使用临时 ad-hoc 状态记录。

### 决策留痕
13. 用户做出的实质性决策必须写入 Brain `decisions` 表，不放进 memory 或 CLAUDE.md。

### 代码规范
14. 禁止创建 `*New.tsx` / `*Old.tsx` / `*Backup.*` 等临时版本文件。
15. 禁止在仓库根目录堆放临时脚本。
16. 不主动创建 markdown 文档，除非用户明确要求。
17. 单文件超过 500 行需拆分；同一段逻辑重复出现 3 次以上需提取为函数。
18. 完成任务后必须清理调试用的 `console.log`、注释掉的死代码、未使用的 import。

### 业务回归
19. 业务回归必须调用真实生产实现或入口，禁止复制实现自证。
20. 缺陷回归须接入当前必需 CI。关键缺陷须证明业务断言能捕获故障，导入失败或未收集不算。功能仍在用时不得删其回归。功能退役须核实现行消费者并同步处置专属测试，保留历史数据兼容保障。

### 验收标准
21. 功能验收必须验证真实产出效果（视频用 ffprobe、数据写入查记录）；明确必需门禁、告警、按需检查及尚未核验机制，不得把文件存在、模拟边界通过或一次 CI 绿灯当作真实业务验收。

### 凭据管理
22. API Key / Token / 密钥等凭据一律不提交进 git；`.gitignore` 必须排除 `.env` / `*.key` / `*.pem` 等敏感文件模式。

### AI 自我检测
23. 当输出中出现"手动/您可以/暂时禁用/等待用户/绕过/临时/跳过/忽略/先不管/稍后"这类推诿性措辞时，必须停下重新分析并自动解决问题，不能把困难推给用户。
<!-- HARD_RULES:END -->

---

## 统一层级（决策 9d5fce74，2026-09-27）

本节把研发侧（价值流/能力）与 OpenClaw 侧（部门/Agent/Skill/Workflow）合成一棵树，是下方词汇对照表的上位定义。
每个术语有且只有一对正式名：**English 名 + 中文名**，对话、UI、文档一律成对使用。

```
Area 领域 → Department 部门 → Value Stream 价值流 → Capability 能力 → Backbone Activity 主干活动 → Step 步骤
                                                      ║ 一对一
                                                   Workflow 工作流（能力跑起来的样子）
```

### 结构层（做什么）

| 层级 | English | 中文 | 定义 | 例子 | 旧叫法（退役） |
|---|---|---|---|---|---|
| 1 | Area | 领域 | 最大的业务范围 | ZenithJoy、Cecelia | — |
| 2 | Department | 部门 | Area 的下一级，即 Notion Areas 的 Sub-Area；拥有价值流和数字员工 | 运营部 | Sub-Area |
| 3 | Value Stream | 价值流 | 为某类用户持续创造一种价值的整条线；一个部门可含多条 | 智能获客、智能客服 | 线 / Line / Journey |
| 4 | Capability | 能力 | 价值流里能独立交付的一项本事；与一条 Workflow 一对一 | 关键词获客、对标账号获客 | 路 / Golden Path / Ability |
| 5 | Backbone Activity | 主干活动 | 能力的有序阶段，即 Workflow 的各阶段 | 视频发现、线索评分 | 骨干步骤 |
| 6 | Step | 步骤 | 活动再往下分的最小交付单元；分 Feature 特性（客户为之而来）与 Enabler 使能项（门槛/管道）两种 | AI 生成草稿、扫码登录 | 挂片 |
| — | Acceptance Criteria | 验收标准 | 挂在步骤或活动上的可验证断言 | 线索写入飞书表 | 格子 |

### 执行层（谁来干、怎么跑）

| English | 中文 | 定义 | 与结构层的关系 |
|---|---|---|---|
| Workflow | 工作流 | 能力的运行实现：n8n 画布、定时任务或代码；可由多个 Agent 执行，也可代码与 Agent 混合 | 与 Capability 一对一，共用同一个 key |
| Agent | 数字员工 | 执行活动的员工，含 OpenClaw agent 与常驻服务 | 属于一个 Department；执行一个或多个 Backbone Activity |
| Skill | 技能 | 可被多个 Agent 共享的最小操作单元 | 被 Step 调用 |
| Run | 运行记录 | Workflow 跑一次的记录 | 属于一个 Workflow |
| Work Item | 工作项 | 为造出或改进某个能力而做的一件工作，交给 Kernel/Harness 写代码 | 挂一个 Capability |

### 硬规则

1. **能力与工作流是同一个东西的两面**：清单只列 Capability；说"怎么实现"时才说它的 Workflow。
2. **Step 不再指主干活动**：旧词"骨干步骤"= Backbone Activity；新 Step 是活动的下一层。
3. **Skill 中文叫「技能」**，不得叫"能力"，避免与 Capability 撞名。
4. **部门只有一套**：Notion Areas 的 Sub-Area；不另建部门表或部门库。

---

## 词汇对照表（决策 a340f100，2026-08-06）

本表是 Cecelia 与 ZenithJoy 全体执行体（Claude / Codex / Grok）在对话、UI、文档中使用的**唯一术语标准**。
左列为退役旧词，只在解释历史内容时可作括号注解出现，不得作为正式称呼。

| 旧词（退役/别名） | 正式中文 | 正式英文 | 出处 |
|---|---|---|---|
| 线 / Line / lane | 价值流 | Value Stream | SAFe |
| 路 / Golden Path / 大Ability | 能力 | Capability | SAFe（Golden Path 保留为内部别名） |
| 骨干步骤 | 主干活动 | Backbone Activities | Story Mapping |
| 承诺 | 成果 | Outcome | 产品管理 |
| 挂片·客户价值件（旧 kind=ability） | 特性 | Feature | SAFe/Scrum |
| 挂片·使能件（旧 kind=feature） | 使能项 | Enabler | SAFe |
| 格子 | 验收标准 | Acceptance Criteria | Scrum/BDD |
| 11 要素 | 完成定义+非功能需求 | DoD + NFRs | Scrum/ISO 25010 |
| 贯穿 | 行走骨架 | Walking Skeleton | Cockburn |
| 加厚 | 增量 | Increment | 敏捷通用 |
| 厚度 | 成熟度 | Maturity | 通用 |
| 感知者 | 用户画像 | Persona | UX |
| 横切件 | 横切关注点 | Cross-cutting Concern | 架构 |
| 共享前置 | 入驻流程 | Onboarding | SaaS |
| 工厂域 | 内部平台 | Internal Platform | Team Topologies |
| 推进项 | 工作项 | Work Item | Scrum |

### 硬规则

**ability / 大Ability / 小ability 全面退役，对话/UI/文档禁用；库值 `kind=ability` 仅作历史值。**

### 库表映射（第三阶段视图别名）

| 现有表 | 视图别名 |
|---|---|
| `journeys` | `value_streams` |
| `golden_paths` | `capabilities` |
| `journey_steps` | `backbone_activities` |
| `journey_features` | `features`（`kind: feature \| enabler`） |
| `journey_step_links` | `acceptance_criteria` |
| `advancement_items` | `work_items` |

> 表名 / 字段名 / API 路径 / 命令在第三阶段视图别名落地前**保持原样**，只有正文叙述用词按上表切换。
