# cecelia-brain Docker image
# 从仓库根 (CONTEXT = ROOT) 构建，因为 monorepo 用 npm workspaces 把依赖 hoist 到根 node_modules
#
# 构建方式（见 scripts/brain-build.sh）:
#   docker build -t cecelia-brain:latest -f packages/brain/Dockerfile .
# （. = repo root，不是 packages/brain 子目录）

# ── Stage 1: Dependencies ──
FROM node:22-alpine AS deps
WORKDIR /repo
# 复制 workspace manifests
COPY package.json package-lock.json ./
COPY packages/brain/package.json packages/brain/
# 只装 brain 子 workspace 的生产依赖（ignore scripts 加速）
RUN npm ci --workspace=packages/brain --omit=dev --omit=optional --ignore-scripts

# ── Stage 2: Runtime ──
FROM node:22-alpine
# v1.228.2 (2026-05-05): 加 docker-cli-compose（docker compose plugin）。
# 旧版只装 docker-cli → 缺 'docker compose' 子命令 → brain-deploy.sh 调
# `docker compose -f docker-compose.yml up -d` 报 "unknown shorthand flag: 'f' in -f"
# → webhook deploy 永久 fail。手动 host 跑 OK 因为 host 装了 compose plugin。
# 加 docker-cli-compose 让 container 内 docker compose 子命令可用。
# postgresql-client (createdb/dropdb/psql)：WS1 预览闸 preview-env-start.sh 用
# `createdb -T cecelia cecelia_preview_<PR>` 克隆生产快照做数据隔离，容器内此前没装过，
# 实测(PR#3801) Step4 直接报 "createdb: command not found" 失败退出。
# sqlite：feishu-task-ledger 只读查 OpenClaw 执行流水（判断秋米有没有真派 agent 去干活）。
# sqlite CLI 的 -readonly 保留既有只读查询边界，不依赖 Node 内置模块。
RUN apk add --no-cache curl bash python3 procps tini docker-cli docker-cli-compose docker-cli-buildx git openssh-client ca-certificates postgresql-client sqlite flock \
 && docker buildx version \
 && adduser -D -u 1001 cecelia

# 接入控制面只安装公开CLI；service token运行时从只读凭据挂载读取。
# https://releases.1password.com/developers/cli/2.32.1/
RUN case "$(apk --print-arch)" in \
      x86_64) OP_ARCH=amd64; OP_SHA=64a49db2d1b0333f3bee88546e3e84995e530e25f2c783fb5d4081d01a05b2a1 ;; \
      aarch64) OP_ARCH=arm64; OP_SHA=cf6d114b12079ba5ac4f3ea6c69d331c06565c361aeae77f8c20868bd94c9885 ;; \
      *) exit 1 ;; esac \
 && curl --fail --silent --show-error --location --max-time 60 \
      "https://cache.agilebits.com/dist/1P/op2/pkg/v2.32.1/op_linux_${OP_ARCH}_v2.32.1.zip" -o /tmp/op.zip \
 && echo "${OP_SHA}  /tmp/op.zip" | sha256sum -c - \
 && unzip -p /tmp/op.zip op > /usr/local/bin/op \
 && chmod 0755 /usr/local/bin/op \
 && test "$(/usr/local/bin/op --version)" = 2.32.1 \
 && rm /tmp/op.zip

# Install Codex CLI globally so triggerCodexReview() in executor.js can spawn it.
# 历史事故：容器漏装 codex CLI → spawn ENOENT → cecelia-run breaker failures=351 OPEN
# → 阻断所有 dispatch（spec_review/code_review_gate/arch_review/initiative_review）。
# 容器内默认路径 /usr/local/bin/codex，由 docker-compose CODEX_BIN env 显式指定。
# 2026-08-05 事故：0.116.0 读宿主 0.146.0 维护的团队 config（default_permissions 新键）启动即死，
# arch_review 全量秒挂。codex 版本必须与宿主 brew codex / ~/.codex-team* config 保持兼容。
RUN npm install -g @openai/codex@0.146.0

# Install gh CLI for shepherd.js (gh pr view/merge) and harness-watcher.js (gh run list).
# Use release tarball (not apk's github-cli, which lives in community repo and is less stable).
RUN GH_VERSION=2.87.3 \
 && case "$(apk --print-arch)" in \
      x86_64) GH_ARCH=amd64; GH_SHA=c6e5537631fca45f277ef405ce8751d139b491e9402cc20891a003525a8773b2 ;; \
      aarch64) GH_ARCH=arm64; GH_SHA=5f5d89563bf26751e2173b37e594065504e85b6b781c1f1832d24bf2c2b4554f ;; \
      *) exit 1 ;; esac \
 && curl --fail --silent --show-error --location --max-time 60 \
      --retry 2 --retry-delay 1 --retry-max-time 180 \
      "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${GH_ARCH}.tar.gz" -o /tmp/gh.tar.gz \
 && echo "${GH_SHA}  /tmp/gh.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/gh.tar.gz -C /tmp \
 && mv /tmp/gh_${GH_VERSION}_linux_${GH_ARCH}/bin/gh /usr/local/bin/gh \
 && GOGC=off /usr/local/bin/gh --version | head -n 1 | grep -F "gh version ${GH_VERSION} " \
 && checks_help="$(GOGC=off /usr/local/bin/gh pr checks --required --json name,bucket --help)" \
 && fields="$(echo "$checks_help" | sed -n '/^JSON FIELDS$/{n;p;}' | tr ', ' '\n')" \
 && echo "$fields" | grep -qx name \
 && echo "$fields" | grep -qx bucket \
 && rm -rf /tmp/gh_${GH_VERSION}_linux_${GH_ARCH} /tmp/gh.tar.gz

# 工具安装不依赖源码SHA；在稳定层之后烙入，保留后续导入及运行期身份对账。
# build: docker build --build-arg GIT_SHA=$(git rev-parse HEAD) ...
ARG GIT_SHA=unknown
ENV GIT_SHA=${GIT_SHA}

WORKDIR /app

# npm workspaces hoist：deps 在根 node_modules，packages/brain/node_modules 有少量软链
# 把两处 node_modules 都拷过来（运行时 Node resolver 可以从 /repo/packages/brain/node_modules
# 向上找 /repo/node_modules）
COPY --from=deps /repo/node_modules /repo/node_modules
COPY --from=deps /repo/packages/brain/node_modules /repo/packages/brain/node_modules
# Brain 源码运行在 /app；把 hoisted 依赖与 workspace-local 冲突版本合并到
# /app/node_modules，避免 ajv 等只能落在 packages/brain/node_modules 的直接依赖不可见。
COPY --from=deps /repo/node_modules /app/node_modules
COPY --from=deps /repo/packages/brain/node_modules /app/node_modules
# 预览环境用根 lock 对账分支依赖；没有这个不可变指纹时只能为每个 PR 重装依赖。
COPY --from=deps /repo/package.json /repo/package.json
COPY --from=deps /repo/package-lock.json /repo/package-lock.json
# 源代码
COPY packages/brain/server.js ./
COPY packages/brain/src/ ./src/
# 原生Agent只在受管worker执行；Brain保留固定发布包与校验代码。
COPY packages/brain/scripts/native-agent/ ./scripts/native-agent/
COPY packages/brain/scripts/native-agent-release.mjs ./scripts/
COPY packages/brain/scripts/coding-workflow/lib/codex-auth.mjs ./scripts/coding-workflow/lib/
COPY packages/brain/scripts/coding-workflow/lib/codex-session.mjs ./scripts/coding-workflow/lib/
COPY packages/brain/scripts/coding-workflow/lib/provenance-path.mjs ./scripts/coding-workflow/lib/
COPY packages/brain/scripts/coding-workflow/lib/preview-bridge.mjs ./scripts/coding-workflow/lib/
COPY packages/brain/scripts/coding-workflow/lib/preview-browser.mjs ./scripts/coding-workflow/lib/
COPY packages/brain/scripts/coding-workflow/lib/production-targets.mjs ./scripts/coding-workflow/lib/
# 与同一冻结Git构建源绑定的说明书；不从宿主可变工作区补读。
COPY docs/instruction-book/ ./docs/instruction-book/
ENV INSTRUCTION_BOOK_DOCS_ROOT=/app/docs/instruction-book
COPY packages/brain/scripts/fleet-worker/ ./scripts/fleet-worker/
COPY packages/brain/scripts/register-coding-product.mjs ./scripts/
COPY packages/brain/scripts/registered-coding/grants.mjs ./scripts/registered-coding/
COPY packages/brain/scripts/registered-coding/worker.mjs ./scripts/registered-coding/
# 底座回执路由读取已有 DBOS 运行；只打包读取助手，执行器仍由外部 Worker 承担。
COPY packages/brain/scripts/commander-workflow/runtime-support.mjs ./scripts/commander-workflow/
# 封印闸 contract-test-paths-seal.js 与 CI 共用同一条 Test Contract 解析链（同一把尺子）。
# 库 SSOT 在 repo 根 scripts/lib（engine devgate / pyramid-guard 同用），容器内镜像到
# /app/scripts/ 供 src 内相对 require（缺失时 Brain 启动即死 fail-closed，smoke 把关）。
COPY scripts/brain-image-retention/ ./scripts/brain-image-retention/
COPY scripts/test-pyramid-guard.mjs ./scripts/
COPY scripts/lib/test-contract-paths.cjs ./scripts/lib/
COPY scripts/extract-contract-e2e.cjs ./scripts/
# skill 分发漂移 job（skill-dist-drift.js）经 ssh 把这份清单脚本送到目标机执行；SSOT 在 repo 根 scripts/。
COPY scripts/skill-manifest.sh ./scripts/
# steps 投影 sync（#5705）：仓库 step-dod.json → Brain steps 表，走 DB_DEFAULTS 直连，只能在容器内跑；
# 09-30 上产靠手工 docker cp 进容器（任务 b2bba893），进镜像后 docker exec 直接可用。
COPY packages/brain/scripts/sync-steps-from-workspace.mjs ./scripts/
COPY packages/brain/scripts/phone-registry-agent.py ./scripts/
COPY packages/brain/config/ ./config/
COPY packages/brain/migrations/ ./migrations/
COPY packages/brain/package.json ./

# 构建期启动导入守卫：新增 workspace-local runtime 依赖时，镜像必须当场失败而非部署后秒死。
RUN node --input-type=module -e "await import('./src/lib/map-manifest-schema.js')"
RUN node --input-type=module -e "import {readInstructionBook} from './src/routes/instruction-book.js'; const book=readInstructionBook(); if(!Array.isArray(book.skills)||!Array.isArray(book.features)) throw new Error('invalid instruction book artifact')"
RUN node --input-type=module -e "await import('./src/work-router.js')"
RUN node --input-type=module -e "const {legacyRecords}=await import('./src/execution-directory/legacy-policy.js'); legacyRecords({env:{}})"
RUN NODE_ENV=test DB_NAME=cecelia_scratch DB_HOST=127.0.0.1 DB_PORT=1 node --input-type=module -e "const {createWorkflowFoundationRouter}=await import('./src/routes/workflow-foundation.js'); if(typeof createWorkflowFoundationRouter!=='function') throw new Error('workflow foundation route missing')"

# Root user: 容器内需要访问 /var/run/docker.sock 调 dockerd spawn 兄弟容器。
# macOS 宿主没有 docker group，gid 映射不稳定；direct root 最简单。
# 安全边界由 docker-compose.yml 提供：read_only filesystem + 只读凭据挂载 + tmpfs /tmp 100M
USER root
# HOME=/Users/administrator：让 os.homedir() 和 docker-executor 生成的 mount 路径一致。
# compose 把宿主 /Users/administrator/.X 挂到容器内**同名**路径，
# 这样：
# - docker-executor 构造子容器 mount 时走宿主路径 → docker daemon 能解析
# - Brain 内部 os.homedir() 拼的路径 → 和容器内挂载点一致，existsSync 能过
ENV HOME=/Users/administrator

HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD curl -f http://localhost:5221/api/brain/tick/status || exit 1

ENTRYPOINT ["tini", "--"]
CMD ["node", "--max-old-space-size=3072", "server.js"]
