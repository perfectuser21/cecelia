# Cecelia

AI Virtual Butler System - 24/7 自主运行的管家系统。

## 架构

```
packages/brain      → Brain 后端（调度/决策/保护，端口 5221）
scripts/dev         → 开发写入守卫与工作树工具
scripts/ci          → 仓库检查与发布验证
packages/brain/src/orchestrator → 执行内核与公共 Runner
packages/workflows  → Agent 协议 + N8N 配置
apps/api            → 前端 API 层
apps/dashboard      → React UI（端口 5211）
```

## 开发

通过团队 `/dev` 在独立工作树按固定版 P-Stack 开发。见[开发工具说明](.agent-knowledge/dev.md)。

```bash
# Brain
cd packages/brain && npm ci && npm test

# Dashboard
cd apps/dashboard && npm ci && npm run dev
```

## 部署

```bash
bash scripts/brain-build.sh    # 构建 Brain Docker 镜像
bash scripts/rolling-update.sh # 零停机部署
```
