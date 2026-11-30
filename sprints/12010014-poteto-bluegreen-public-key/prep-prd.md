# Bug PrepPRD：修复 Poteto 验签公钥在 Brain 蓝绿发布中的传递

## 症状

生产发布 46455439949 的 staging 已通过，但 green 通过 Docker `--env-file` 继承现役 blue 的多行 Ed25519 公钥时，把 PEM 后续行当成独立环境变量，导致 `END PUBLIC KEY` 含空白并启动失败，旧版恢复派单。

## 根因假设

`docker inspect` 输出的容器环境以 `KEY=VALUE` 表示，其中 VALUE 可以含真实换行；当前 `bluegreen_green_run_args` 将该输出直接写成 Docker env-file。Docker env-file 是逐行格式，不能无损表达含换行的 VALUE，因此 PEM 被拆行。

## 关联上下文

- 相关 Journey/Ability：Brain 蓝绿发布
- 相关 Issue：未匹配到现存 Issue
- 相关历史决策：未匹配到相关 decision

## 修法

在 `scripts/lib/bluegreen.sh` 的 blue→green 环境交接边界，把每个环境条目转换成 Docker 可无损读取的表示；环境值不进入 `docker run` 参数或日志。保留现有卷、单行环境变量、内部 token 透传与失败保留 blue 行为。

## Regression Test 计划

扩展蓝绿部署真实调用面测试，生成合成 Ed25519 密钥和签名，让 fake/真实 Docker blue 携带多行 PEM，验证 green 子进程读取后的公钥指纹及验签结果一致。先在当前实现上确认测试失败并提交，再实现最小修复。守卫接入现有 ops CI 覆盖清单，并故意恢复旧写法证明会报红。

## 验收标准

- [ ] failing test 先 commit（commit-1）
- [ ] 修复代码让 test 变绿（commit-2）
- [ ] 已为本 bug 配 proven-to-fire 守卫（亲眼看它报红过一次）
- [ ] 合成多行 Ed25519 PEM 在 green 子进程中的指纹与 blue 一致且验签成功
- [ ] 正常单行 env 保持兼容；失败不切换 blue；密钥不进入命令参数或日志
- [ ] CI 全绿并合并单个 PR
