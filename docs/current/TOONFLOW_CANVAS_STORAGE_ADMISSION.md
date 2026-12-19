# Toonflow 画布素材热修准入

Brain 的 `canvas-storage-approval.json` 固定已审查的 Toonflow 产品基线、Cecelia 见证合并提交和两个源码文件的内容摘要。登记素材范围后，批量混剪继续沿用原有来源和断言。

| 产品改动 | 候选内的验收文件 |
| --- | --- |
| `apps/server/scripts/trimStore.ts` | `deploy/delivery/tests/test_trim_store_quota.py` |
| `apps/web/src/pages/workspace/panels/canvas/index.vue` | `deploy/delivery/tests/test_canvas_upload_persistence.py` |

## 登记和发布顺序

1. 将 Cecelia [#7114](https://github.com/perfectuser21/cecelia/pull/7114) 中经审核的见证合入受保护主干，再固定 `packages/brain/canvas-storage-witness/test_trim_store_quota.py` 与 `packages/brain/canvas-storage-witness/test_canvas_upload_persistence.py`。按真实红绿证据核对测试。裁剪用例用 Linux ext4 项目配额和真实 Unix socket，画布用例用真实 Chromium、HTTP、工作区文件和重新打开后的节点。断言源提交可以先在 Cecelia 合入，Toonflow 的旧基线无需先合入会红的产品测试。
2. 用 Brain 决策和在用的 `video_editing`（视频剪辑）能力及其「公域曝光」价值流审核 `canvas-storage-approval.json`。分别记录产品基线和两个独立测试的 commit、tree、精确文件 blob 与 SHA-256。部署经审查的策略后，调用内部全局 `POST /api/brain/implementation-ci/canvas-storage/source`，请求体为 `{"policy_digest":"<sha256>"}`。登记重新读取两个仓库的固定对象。素材使用独立的技术范围和断言，沿用产品树里现有的能力和价值流。重复登记读回同一来源。
3. 以规范 Toonflow 仓库、核准基线及 `["canvas_materials"]` 通过普通建单和有头认领。将两项热修和两个验收文件放入同一候选。验收文件须逐字节复制已核准见证。影响合同记录两项现有格式的 pytest 断言。真实差异只接受上表四个精确路径和经审核的 `.github/workflows/serverBuild.yml`，并从候选 commit 的 Git tree 和 blob 重新核对两个测试与独立见证的 SHA-256。增加音轨或其他路径、改动测试、替换成符号链接均被拒绝。
4. Toonflow 原生必需回归在完整候选 HEAD 上执行两项业务断言，登记核对工作流文件摘要。裁剪环境须提供带独立 tmpfs 的 Linux mount namespace、Bun 和项目配额工具。画布环境须提供 Bun、Chromium、Playwright 和 FFmpeg。沿用已有的合并、发布和同镜像验收。现有结构化断言执行器要求测试在候选仓库内被 Git 跟踪，两个精确副本满足该要求。发布验收核对候选 HEAD、业务证据与两地发布回执。

策略未核准、Cecelia 见证尚无可用的受保护提交或现有产品基线发生变化时，素材范围不开放。
