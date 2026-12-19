# 通用任务端到端验收

验收对象是中文任务经英文镜像、Brain 和 Mac Studio 的无头 Codex 执行后，把结果回写到两张任务表。每次选用同一来源范围里已注册、已发布的原生 workflow；按其输入协议造测试数据。测试只需一次真实工具操作和一个可独立复算的结果。

| 顺序 | 检查点 | 通过证据 |
| --- | --- | --- |
| 1 | 中文任务以“委派”提交，选定 workflow | 记录中文原页、时间、来源租户、workflow key 和实际输入。 |
| 2 | 英文 Tasks 出现镜像 | 英文页标记指向原中文页，中文页回指同一英文页。 |
| 3 | Brain 接单 | 两页指向同一 Task；Task 固定了工作流版本、发布、机器和实际输入。重复拉取仍为一单。 |
| 4 | Mac Studio Worker 启动无头 Codex | Worker 的任务号、运行号和已发布版本吻合，实际读取主 Skill 和 Activity Skill，主子线程可区分。 |
| 5 | 核验结果及双表 | 从本次运行产物独立复算。Brain 记录实际结果，中英文原页均达到对应终态且回执指向本次运行。 |

**可重复的独立样本。** 中央仓的 foundation-hash-challenge Workflow Skill 要求主 Agent 派一个子 Agent，Activity Skill 要求用工具计算随机字符串的摘要。运行以下命令可在有生产同款 Codex 的 Mac 上验证第 4 步及第 5 步的产物核对。该命令为本机样本分配新的编号和私有临时目录，不向线上 Notion 或 Brain 派单。Worker 配置由调用方提供，使用其中现有的 Codex 和登录方式。

```sh
python3 "$消费仓/scripts/skills-source.py" install --workspace "$消费仓"
python3 "$消费仓/scripts/skills-source.py" verify --workspace "$消费仓"
node tests/fixtures/foundation-hash-challenge/run.mjs /绝对路径/foundation-worker.json "$消费仓"
```

消费仓使用包含这两份 Skill 的中央来源锁。成功时打印随机输入、SHA-256、主子线程标识和本轮证据目录。验收器核对进程日志中的主线程、协作工具回执、子 Agent 写回的身份和摘要，以及原始 Task/Run。可用输出的原始 challenge 自行复算：

```sh
printf %s "$challenge" | shasum -a 256
```

**入口回归。** 在已准备本地 `cecelia_scratch` 数据库和项目依赖的开发机执行以下命令。该用例在同一私有 schema 发布两个名字不同的样本，以同一团队来源、主机和仓库授权提交，并核对实际数据库行。样本不写入生产工作流目录。

```sh
cd packages/brain
DB_NAME=cecelia_scratch DB_HOST=/tmp DB_USER="$(id -un)" \
TEST_DB_URL="postgresql://$(id -un)@127.0.0.1/cecelia_scratch" \
npx --no-install vitest run --config vitest.integration.config.js \
  src/__tests__/integration/workflow-foundation.pg.integration.test.js -t '中文来源按注册'
```

线上端到端报告须列出同一张真实任务的中英文页面、Brain Task/Run、生产主机和实际业务结果。上面两个可复跑的检查分别覆盖入口和执行段；只有同一单贯穿表中五步才算线上通过。
