# Cecelia 开发工具

编程从团队 `/dev` 进入，沿用 Brain 原单和固定版 P-Stack。创建工作树前由原负责人核对任务与开放 PR。PR 跟进和合并分别按 Babysit 和 Shipping 执行。

| 能力 | 归属 | 验证 |
|---|---|---|
| 分支、Bash、路由回执与主仓写入守卫 | `scripts/dev/hooks/` | 同目录 `__tests__` 的真实 stdin/Git/receipt 回归 |
| 共享 hook 函数 | `scripts/dev/lib/hook-utils.sh` | hook 合同行为 |
| worktree 与 guardian | `scripts/dev/worktree/` | `scripts/dev/__tests__` 私有 Git/FD201/清理回归 |
| Claude launcher | `scripts/claude-launch.sh` | `scripts/dev/__tests__` 私有 HOME/argv/cwd 回归 |
| 旧 codex_dev adapter | `packages/brain/scripts/codex-bridge/` | Brain runner/bridge 回归 |
| Skills 正文 | `zenithjoy-skills` 中心仓 | 固定来源恢复、所有权与合同 |

`hooks` 是到 `scripts/dev/hooks` 的兼容符号链接；安装器使用新 owner，不依赖旧包。运行 `node scripts/dev/check.mjs`，主 CI 的 scripts 组件会执行同一入口。缺测试集合、脚本语法错误或真实子进程失败均返回非零。测试只操作私有 fixture；不得用生产 Brain 验证测试效果。
