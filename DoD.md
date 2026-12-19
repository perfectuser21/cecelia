# Cecelia 独立验收运行依赖

Task: b2d409a0-76f5-4436-a236-468cd5a07cc6
GP-Anchor: none(infra)

- [x] 正式入口 python3 packages/brain/scripts/fleet-worker/poteto-qa-release.py stage <revision> <repo> <output> --npm-cache <cache> --brain-image <image-id> 经过 main() 解析、组装并校验发行包，向安装器仅请求只读验包，核对本机镜像身份、平台、基础镜像与工作区锁文件，两层 Cecelia 清单仅变更镜像。默认保持原行为。
  Test: manual:cd packages/brain && npx --no-install vitest run scripts/fleet-worker/poteto-qa-release.test.js scripts/fleet-worker/poteto-qa-probe.test.js scripts/fleet-worker/poteto-qa-cases.test.js
- [x] 从固定提交构建 Brain 运行依赖，隔离容器从 /workspace 完整 Git 归档加载 runOpsNotionPush。
  Test: manual:bash packages/brain/scripts/fleet-worker/build-qa-brain-image.sh "$(git rev-parse HEAD)"
- [x] 同镜像、同输入运行两个完整归档，检查成功和失败记录的状态、任务与运行编号、原页关联及读回正文。主线缺少关系及结果，#7267 两者齐全。运行异常不得作为主线的业务差异。
  Test: manual:bash packages/brain/scripts/fleet-worker/verify-qa-brain-image.sh "$IMAGE" 324480f3d0c714d73a3231e46854d68785772a7b 5c4aaa2efb920edfc8e8a69637c76f96fa6838c2
  Test: manual:node --test scripts/ci/__tests__/basic-qa-brain-image.test.mjs
