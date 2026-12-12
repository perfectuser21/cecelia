# Cecelia 独立验收运行依赖

Task: b2d409a0-76f5-4436-a236-468cd5a07cc6
GP-Anchor: none(infra)

- [x] 发行组装指定 --brain-image 时核对本机镜像身份、平台、基础镜像与工作区锁文件，两层 Cecelia 清单仅变更镜像。默认保持原行为。
  Test: manual:cd packages/brain && npx --no-install vitest run scripts/fleet-worker/poteto-qa-release.test.js scripts/fleet-worker/poteto-qa-probe.test.js scripts/fleet-worker/poteto-qa-cases.test.js
- [x] 从固定提交构建 Brain 运行依赖，隔离容器从 /workspace 完整 Git 归档加载 runOpsNotionPush。
  Test: manual:bash packages/brain/scripts/fleet-worker/build-qa-brain-image.sh "$(git rev-parse HEAD)"
