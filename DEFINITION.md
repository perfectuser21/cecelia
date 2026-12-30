# Cecelia 定义文档

**Brain 版本**: 1.445.731

Director 在授权的 F1 项目中为可判定的单目标冻结独立写域，未知、依赖和重叠请求保留串行。执行前重验授权并约束写入，候选按真实变更复核。

受管编程查询区分正在工作、已退出待交付、需人工处理和运行未确认。交付重试核对原认领租约、运行、候选和签名退出回执，保留验收上限与原交付门禁。

研发方法由原生 P-Stack 选择。新任务不启动本机 Supervisor，历史任务仍可查询和停止。Cecelia 有头任务明确只交 PR 时，Brain 读回开放候选和验收结果，不登记合并。

原生 Codex 工作流在激活目标或续接线程前登记执行者。Host 中断后，只有原线程、冻结输入、执行权和动作账可核验，且旧执行者已退出时才接续。冷恢复已有交件须通过冻结验证器。

Cecelia 项目新建的 Director F1 编程单在入队时冻结机器验收资格。独立进程读取合并结果，Brain 复核授权后保存机器回执。机器回执不代表用户已读，旧单和指定读取人要求保持不变。

Mac Studio 的 Worker 按 UTC 日在健康采样时后台统计数据卷和受管目录，较昨日增长至少 10 GiB 时记录告警。机器看板按受管开发与 QA 请求关联 Brain 任务责任角色，展示普通文件分配量，共享和归属不明的文件单列。

Director 仅在新编程任务入队事务提交成功后请求调度唤醒。重复、拒绝、回滚和非编程请求不触发唤醒。

西安两台 Mac 通过 SSH 独立判断主机状态。通用编程预算只计入当前获授权的主力 Worker，零槽时预算为零。脚本和非编程预检仍读取逐机资源。

Director 旧版受管退出回执仅在原 Worker 重新验签且身份、认领和退出结果一致时进入既有交付复核。复核次数受限，保留原回执与拒绝记录。

实时监控按调度有效容量和同一份归属快照展示三区占位，仅对复核存活的当前运行亮灯。

执行机周期采样在 5 秒撤销容量，原请求在 8 秒前返回时，只有当前目录、机器身份、采样时间和完整基础准入均通过才恢复容量。

项目选单和通用派发池逐条核对迟结算的旧运行。合并候选、退出回执与结算事件一致且无执行占用时，释放两处位置，保留原单验收状态。

受管编码旧候选可用已绑定的校验清单复核独立报告。读取时按原双版本顺序核对全部摘要，新增或变更候选仍须逐份绑定验收项。

运行健康事件按成功派发、去重任务、重复派发、失败和完成分别统计。队列同时报告总量和静态可派量，超时任务单列有头待核、已退出和独立工作者，未证实归属仍计入停滞。

定向编程请求与自动派发共享项目互斥和编程席位。仅允许认领符合正式路由的排队任务，启动失败时只归还本次认领。

Director 仅为服务端核准的两条 Cecelia F1 请求冻结各自的单文件写入范围。选单和认领复核现行授权、活动投影、任务内容与路由回执。宽泛或重叠的 F1 写入仍串行。

通用派发池复核受管编程的当前退出回执和执行归属后释放占位，保留任务和交付候选。

cecelia-run.sh 删除已退役的 Claude 无头执行逻辑，保留明确拒绝和独立 --dry-run 参数的标识输出。

节点健康采集凭正式接入记录与采集路由回执进入独立脚本通道。选单和认领时核验授权、设备状态与脚本，沿用主机压力和并发限制。
Director 冻结的 Cecelia 精确写集只有在任务、正式收据与当前 active Map 写集一致、主分支身份有效且现役精确执行授权存在时进入同项目写集调度闸；伪造、失权、节点撤销、写集漂移或证据不一致继续串行。

Director 编码入口可从服务器项目授权中的需求绑定解析当前 active Map capability。只有无目录前缀、非空且安全的精确文件写集才冻结到任务和正式路由收据；绑定缺失、撤销、歧义、目录级或重叠时沿旧节点串行并记录具体缺口。客户端仍不能提供写入范围。

Director 受管编码合并交付恢复保留精确领取纪元，并把尚未落账的退出回执作为有界暂态重试，避免合法原执行链被永久拒绝。

受管编码候选待交接时，项目派发仅在核实原运行非零退出且没有其他写者、未处理回调或执行冲突后释放占位。领取时复查项目互斥，保留原单及交接证据。

Director 发起的受管编码原单在候选合并后仅凭冻结启动身份、匹配的可信非零退出回执、无并发运行或停止冲突及完整交付证据续接既有核验入口。资格在终态事务内再次锁定核验；缺证和冲突只追加稳定审计原因，不生成终态或交接。

受管候选新增或追加带基线的独立报告时，每份报告须关联原单验收项。未关联时返回 SHIP_REPORT_UNLINKED 和报告标识，保留已登记证据。

同项目同仓的受管编码任务仅在正式路由、服务端隔离工作区、不同分支和不重叠精确写集均核实时并发；未知、目录级或重叠范围保持串行。任务入队和槽位释放通过合并唤醒触发调度，普通 Tick 频率不变。

受管编码与脚本按任务和运行编号记录可核验的资源用量。没有回执的指标保留为空，不按订阅额度估算成本。

受管编程进程经核验非零退出后，释放对应占位。有交付候选时保留验收所需的运行上下文，无候选时只结束运行。任务和租约保持不变。

在 packages/brain 下显式设置 DB_NAME，运行 `node scripts/task-lifecycle.mjs` 只读汇总执行中和阻塞任务。加 `--queued` 只看队列，支持 `--type` 和 `--id`。沿用专属回收器的 codex_dev 不列入报告。
`summary` 按原判据、等待原因、处置和派发状态计数，`owners` 统计认领人或租约领取者。用 `node scripts/task-lifecycle.mjs --queued | jq '.rows[] | select(.dispatch=="excluded")'` 定位应保留给原执行者或专属流程的任务。await_claim 仅表示等待认领。tick_ownership 只反映静态归属，未核验依赖和容量时派发资格为 unknown。母单未结的 QA 补件保留，母单结单后仍须另行核验。
脚本队列的 `evidence.last_script_host_resource_wait` 记录最近一次资源等待。用 `event_at`、`checked_at` 和 `observed_at` 区分事件、检查与采样时间。Mac 的 `cpu_pressure_percent` 来自一分钟平均负载除以核数，`memory_pressure_percent` 表示内存压力。历史缺项为空，当前派发资格仍按原规则判断。
本期保锁续租且原生执行已停止待核的任务列为 native_lease_retained。Commander 的 commander_stop_unknown 表示缺少停止证明，commander_cleanup_pending 表示已停止但清理未完成。
单笔修复仅接受原外部执行者的完整成功回执，事务内复核并记录审计事件，不触发接棒。

定时闹钟按实例派发、执行和验收回执记录结果。总账区分待核、已接力、业务阻断和未认领过期，只有验收通过才更新上次成功时间。GitHub 排程从 Cecelia 主线提交采集，读取失败保留已有排程。

自动 Tick 在原有超时内轮流尝试确定性脚本和普通调度，每轮最多成功派发 20 单。每单重新准入，通道不可派即退出本轮。手动和回调仍只派一单。

定时任务近况和看板按主管标识汇总计划与登记缺口，区分建单快照和最近十个任务中末次派发的执行角色、排队与执行耗时。工作流派单按工作流折叠，主管须逐单登记。

开发任务首次登记 PLAY 时，执行者必须与原单领取者完全一致。运行编号仅标识一次运行。

Director 项目读取复用 coding 建单的仓选择、Work Router 与现役 Map 节点准入，只返回开发目标能否提交、稳定阻因及 Brain→codex_dev→P-Stack 路径；项目 Workflow 目录与编程派工路径明确分离。

研发任务由 P-Stack 独立评审，核对原单、冻结判据、基线与候选的实跑证据。标准 CI 继续运行，合并后核对目标分支。历史签名与拒绝记录保留审计。

V1 批次只读核验支持锁定的 PostgreSQL 私有依赖。私有目录内容不符时拒绝执行，未启用时保留旧入口。

历史故障对账不再调用 OpenClaw 网关。缺少原会话停止证明时拒绝结案，保留原记录和设备保护。

工作流组装就绪检查遇到身份不匹配时仍阻断执行。按本轮运行标识另存白名单拒绝码，区分环境提前拒绝与租户冲突。

F1 由服务端核定适用范围，按不可变来源版本、提交与独立运行身份核对剧本、意外观察和探索三层证据。

编码凭证只读兼容冻结的历史剧本和执行者字段，核验原任务、候选与完整验收证据。首次登记仍要求现行固定版本和受支持的剧本。

受管编码运行仅在非零退出回执签名通过且任务和运行身份一致时回收；运行中、身份改变和无法确认时保持原状态。

现有 Workflow 支持 API 执行，按发布版本冻结 Skill，关联运行与来源页，并保留旧执行器和并发保护。

操作员经独立来源租户、工作流和正式发行绑定提交任务，保留现行 Notion 租户、运行及重试限制。

原生 Workflow 进度使用冻结 Activity 的结构化 MCP 回执；旧终端输出不再作为进度依据。

Toonflow 普通候选登记时，显式提供的运行编号须与当前任务运行一致。

新 Workflow 目标在首轮主线程结束后核对回执，保留已排队的子活动。恢复前已有回执时仍不唤醒执行。

Toonflow 音轨计划按固定来源收据绑定单一有头任务，单独校验认领、释放和失效回队。计划不作为实施审批或业务验收依据。

Toonflow 音轨来源计划通过独立接口登记与读回，核验维护任务、能力归属和固定 Git 树。计划回执不授予业务执行权限。

原生 Workflow 验收完成后，中英文任务页依据同一运行、冻结活动和独立验收回执同步业务摘要与完成进度。

队列告警区分可领取候选与全部待处理任务，并在采集失败时保留上次压力。

旧 Commander 的 Agent 活动结束回执保留原文并按未知结果入账。历史对账只读冻结执行机的原始记录，缺少可靠停止证明时保留执行权。

Agent API 超时后取消活动回合，确认终态并核验删除回执，无法确认时记录未确认。

提供固定来源和摘要校验的 Skill 包读取与显式 Agent API 调用；不自动启用调度或 Notion 入口。

登记仓和 Workspace 的普通编码任务按各自正式路由与当前开发授权判断能否并行。同项目中的异仓写入可以并行，同仓写入、身份不明及未完成的依赖继续阻挡派发。

Brain 每小时对照 GitHub 所有者的非归档仓库，调用已有登记服务补齐新仓的物理身份，并将缺少现役地图的仓库交给只读 P-Stack 调查。

Notion 委派按来源库、租户、机器与受管仓库查找当前实测部署的 Workflow。通用接入固定实际发布版本，Worker 核验原生 Workflow Skill 后启动 Codex。

Workflow 主 Agent 与子 Agent 使用 Worker 所选 Codex 账号的原生配置和工具。任务入口固定资源绑定时，受管 Worker 将本单匹配的设备与账号标识交给主 Agent，租约需实际领取。

委派工作流的 ADB 终态控制回执保存在该 Activity 声明的验收目录，按操作序号独立归档。

发布登记核对同一固定 Skill 的入口及 references 附件摘要。

通用底座支持核验主 Codex 所用的冻结 Workflow Skill 和 Activity Skill。采用主 Agent 委派的发布配置在缺少受限运行权限时拒绝启动，防止按旧宿主模式执行。

已授权的 Toonflow 贡献指南链接复核接棒，从签名合并提交读取固定仓库文件，并在同一子任务写回核验结果。

Toonflow 强制交付按数据库任务创建时刻划分。已启用试点继续按原路由回执精确匹配，历史普通任务重试维持原有交付策略。

Toonflow 原运行按固定 P-Stack 直接交付。仅在原需求明确授权下一棒时冻结复核内容，合并验收后登记并读回子任务。历史交接记录继续有效。

英文 Notion Tasks 可以按授权绑定选择独立发布的 Workflow，通过通用 Worker 执行并回写原任务。

中文 Notion 任务的设备关联按设备清单序列号绑定 Brain 手机台账。所选设备或当前抖音账号不匹配时停止派发，并在中文与英文任务页回写原因。

启动期误判为孤儿的研发任务，恢复前重新核对冻结验收项、独立双版证据及 GitHub 合并身份。普通失败、候选漂移和未合并均拒绝。

独立验收方通过 root 专用 `poteto-qa-cases.mjs` 登记和读回用例。命令从实际 fixture 字节计算 SHA-256，并用独立 generation 目录和原子指针发布；登记树、release 与 active profile 由 root 独占写入，并向固定 Worker 组提供只读权限。probe 读取该目录加载新 Task，旧 v1/v2 manifest 不改写。相同命令只在 launcher、probe、manifest 和管理命令来自同一受保护 release 时原子切换 active profile。

Poteto 生产 E2E 的受控 Mac 基线入口精确允许现役 US/Xian M4，继续校验既有机器 UUID。固定 Runner 镜像的 proof 使用受信容器工具版本，宿主健康准入策略不变，未登记镜像仍拒绝。

开发候选的 Poteto 阶段凭证按候选 HEAD 和冻结 DoD 核对，记录已覆盖项及待验收项。合并门可使用有证据的阶段凭证。结单要求覆盖全部 DoD 的完整凭证，并核对当前候选和合并记录。

Poteto 独立验收的受保护探针只从固定 manifest 选择验收用例。v3 选择键包含 repo、Task、冻结 criterion 与候选 HEAD，并复核 case 定义的 canonical SHA-256。它把指定 Git 提交导入无网络、只读且无宿主挂载的固定镜像，返回与任务输入、提交和 case pin 绑定的真实退出及观察摘要。

Nightly 的三处真实 PG 合同按现役 Codex Agent 路由核对。退役 coding_workflow 领单返回 410 且不创建租约；现役受保护类型继续禁止外部 worker 完成。普通开发任务与不可变回执按 codex_dev / agent_development / codex-bridge 原子登记，生产路由实现不变。

MMV 预发的 101 已审核后继运行可通过单个内部接口读取即时准入快照。接口独立限流，同时核验运行、任务、设备租约、审核和当前部署版本。

工作流对账在单次固定源码核验内复用 Git commit 和 tree 读取。登记与部署提交相同时，读取失败保留原错误并结束本轮。定义冻结分别报告来源读取和已读文件的 JSON 解析错误。

旧夜间任务标记调度器已清退；状态接口保留停用兼容数据，普通 Tick、Notion 任务派发及历史日报读取继续由现役入口提供。

旧 PR Preview 的 `/start`（先鉴权）与 `/allocate` 已退役并返回 410；独立代理、专属 npm cache 的默认 Janitor 与 HTTP 执行链已清退。历史 status/stop/DELETE、持久回执与资源档案继续保留；原生 staging 仍直接分配端口并运行 review-preview。

旧 OpenClaw cron 运行采集、旧 bot 飞书群补账与 bypass 的旧 SQLite 扫描已退出；Notion→Brain 入账、独立员工飞书入口、手机旁路事件及历史 Runs 投影继续保留。

Brain 镜像与主 CI 基线统一为 Node22，image 检查在真实镜像内核对主版本；休眠 Dashboard/PWA 退出默认 CI，前端/API 与原显式 CLI 保留。发布顺序准入仅在取得 operation lock 前有界等待，超时仍拒绝，其他锁保持原策略。

本文是当前仓库的事实入口，不是发布流水账，也不是生产启用台账。历史实现、版本变迁与事故记录通过 Git 历史查询；下列路径指向实际源码。部署状态、环境开关、可用节点与账号授权需从受保护的运行接口和执行回执读回，不能由文件存在推断。

## 系统与边界

Cecelia 负责登记、调度和核对工作；具体执行交给有授权的外部执行体。Brain 使用 Node.js、PostgreSQL 和外部执行适配器；Dashboard 是独立前端。主启动装配见 [server.js](packages/brain/server.js)，公共执行目录见 [execution-directory/directory.js](packages/brain/src/execution-directory/directory.js)。

| 当前事实 | 真源与解释 |
|---|---|
| Brain 默认监听 port 5221 | [server.js](packages/brain/server.js)，部署可通过环境配置覆盖 |
| Tick 默认每 5s 循环 | [tick-loop.js](packages/brain/src/tick-loop.js)，循环间隔可由环境覆盖 |
| Tick 默认每 2min 执行 | 同一模块节流常量；不是每轮循环都派发工作 |
| 丘脑声明 39 个白名单 action | [thalamus.js](packages/brain/src/thalamus.js)；数量说明声明集合，不代表所有生产动作都启用 |
| 皮层额外 4 个 action | [cortex.js](packages/brain/src/cortex.js)；是否调用受任务、策略与运行开关约束 |
| Schema 版本地板为 430 | [selfcheck.js](packages/brain/src/selfcheck.js) 的 EXPECTED_SCHEMA_VERSION；不是最高迁移编号 |
| 任务类型与位置提示 | 下表逐项对应 LOCATION_MAP；完整注册、执行资格与退役状态仍以注册表为准 |

[facts-check.mjs](scripts/facts-check.mjs) 从源码抽取并核对上述七项；其中 LOCATION_MAP 部分只核类型名存在，不核后备值、实际选机或生产启用状态。迁移文件见 [migrations](packages/brain/migrations)，迁移执行器见 [migrate.js](packages/brain/src/migrate.js)；启动检查要求数据库满足 schema 地板。编号唯一性由 [lint-migration-unique-version.cjs](.github/workflows/scripts/lint-migration-unique-version.cjs) 单独校验。

## 任务类型与路由

任务注册表是 [task-type-registry.js](packages/brain/src/lib/task-type-registry.js)。LOCATION_MAP 是仍被建单准入与普通执行读取的后备路由输入，见 [dispatch-route.js](packages/brain/src/lib/dispatch-route.js) 与 [task-router.js](packages/brain/src/task-router.js)。动态路由可覆盖该值；`us`、`xian` 是逻辑分支，不等于当前机器清单、账号配置或真实派发授权。它不是所有可执行类型的全集，不能当作仅供展示的无用副本删除。

| 类型 | LOCATION_MAP 后备值 |
|---|---|
| dev | `us` |
| review | `us` |
| qa | `us` |
| audit | `us` |
| codex_qa | `xian` |
| codex_dev | `us` |
| crystallize | `xian` |
| crystallize_scope | `xian` |
| crystallize_forge | `xian` |
| crystallize_verify | `xian` |
| crystallize_register | `xian` |
| codex_test_gen | `xian` |
| pr_review | `xian` |
| code_review | `us` |
| decomp_review | `us` |
| dept_heartbeat | `us` |
| initiative_plan | `us` |
| initiative_verify | `us` |
| suggestion_plan | `xian` |
| architecture_design | `us` |
| architecture_scan | `us` |
| arch_review | `us` |
| strategy_session | `xian` |
| intent_expand | `us` |
| initiative_execute | `us` |
| explore | `xian` |
| knowledge | `xian` |
| talk | `xian` |
| research | `xian` |
| data | `xian` |
| ci_patrol | `us` |
| strategist_decision | `us` |
| prd_review | `us` |
| spec_review | `us` |
| code_review_gate | `us` |
| initiative_review | `us` |
| scope_plan | `xian` |
| project_plan | `xian` |
| okr_initiative_plan | `xian` |
| okr_scope_plan | `xian` |
| okr_project_plan | `xian` |
| pipeline_rescue | `us` |
| staging_e2e | `us` |

普通任务派发依次受任务注册、资格检查和执行目录约束，入口见 [tick.js](packages/brain/src/tick.js)、[dispatcher.js](packages/brain/src/dispatcher.js) 与 [executor.js](packages/brain/src/executor.js)。`qiumi_task` 使用原生执行入口；`codex_dev` 使用主工作机的受管编码入口，并从执行目录读取该入口的专用账号与仓库授权；`script_run`、`app_server_run` 各有独立执行面。它们的来源身份、租约、账号和可用节点须查执行目录，不从旧固定主机表恢复。

旧自主开发与内容任务在注册表的 RETIRED_DEVELOPMENT_TASK_TYPES、RETIRED_CONTENT_TASK_TYPES 及 payload 守卫中拒绝。兼容类型名或历史行仍然存在不代表允许重启旧编排；`dev` 的有头会话开发与正常任务账本不因此退役。层级规划是否允许还受 [retired-decomposition.js](packages/brain/src/lib/retired-decomposition.js) 约束。

## 任务真身与 Notion 工作面

任务通过 [tasks 路由](packages/brain/src/routes/task-tasks.js) 与运行账本管理，不能用日志文字代替任务状态和执行证据。普通任务派发与 Notion→Brain 入口保留；停止旧自主开发、日报或思考后台不能连带关闭这些入口。

[notion-push-sync.js](packages/brain/src/notion-push-sync.js) 处理工作面同步与委派入账；[notion-leadgen-dispatch.js](packages/brain/src/notion-leadgen-dispatch.js) 校验来源租户、公司、阶段、固定绑定和幂等标识。跨租户批准必须来自受保护绑定，不能凭页面正文猜测 UUID。

独立运行入口见 [standalone-skill](packages/brain/scripts/standalone-skill)，准入前失败的操作者复核见 [run-reconciliation.js](packages/brain/src/routes/run-reconciliation.js) 与 [standalone-start-reconciliation.js](packages/brain/src/workflow-foundation/standalone-start-reconciliation.js)。复核不替换原运行、不改写 worker 回执、不自动重试。

历史日报读取仍由 [nightly-tick.js](packages/brain/src/nightly-tick.js) 的 getDailyReports 和 [goals.js](packages/brain/src/routes/goals.js) 的只读 daily-reports 路由提供；这不是创建新日报的入口，也不要求恢复旧日报生产者。

[Agents API 内部入口](packages/brain/src/routes/openai-agents.js) 在 `POST /api/brain/llm-service/agents/run` 启动单次托管 Agent。部署用 `OPENAI_AGENTS_API_KEY` 供应专用项目密钥，`OPENAI_AGENTS_MODEL` 可指定模型。通过内部鉴权的调用方提供任务文本和可选时限。回执包含会话 ID、最终结果与会话清理状态。

## 后台开关与运行证据

旧夜间任务标记调度器的模块与启动接线已清退；`status/full` 保留停用兼容封套。普通任务派发与历史日报读取保留各自现役入口。

启动接线以 [server.js](packages/brain/server.js) 为准，调度配置见 [scheduler-jobs.js](packages/brain/src/scheduler-jobs.js)。独立思考层开关由 [consciousness-guard.js](packages/brain/src/consciousness-guard.js) 解释；关闭该层保留任务派发、调度和监控。本文不将旧夜间编排、地图扫描、情绪、日报或旧自动开发列作需要启用的服务。

源码仍有兼容模块、启动分支或历史配置时，先核实际消费者和开关，再决定是否清退；当前生产启用状态未在本文验证。不能把模块存在、默认值、测试通过或历史事故记录当作在线证据。

只读运行入口为 `/api/brain/health`、`/api/brain/tick/status` 与 `/api/brain/status/full`，接口实现见 [status.js](packages/brain/src/routes/status.js) 和 [tick.js](packages/brain/src/tick.js)。健康响应只证明相应探针结果；业务完成还须核原任务、运行及产出回执。不要为查看状态触发 tick 或重新派发任务。

## CI 与正式发布入口

主流程只认 [.github/workflows/ci.yml](.github/workflows/ci.yml)：PR 与 main push 执行 security、组件 checks、runtime-integration、浏览器回归和 CodeQL，由 `ci-passed` 核全部必需结果；main push 成功后进入 `brain-deploy`。具体检查命令由 [run-basic-check.mjs](scripts/ci/run-basic-check.mjs) 生成，Brain 单测为现有六分片；Ops 集合见 [ops-checks.mjs](scripts/ci/ops-checks.mjs)。

正式发布从该 workflow 调用 [run-brain-deploy.sh](scripts/ci/run-brain-deploy.sh)，先执行 [brain-deploy-preflight.mjs](scripts/ci/brain-deploy-preflight.mjs) 固定版本、SHA、发布必要性与证据，再进入正式候选验收与发布链。源码绿灯、候选隔离通过、生产 SHA 读回是不同证据；不能用旧 compose 命令、历史环境图或另一条工作流代替正式入口。

深度数据库与隔离容器回归见 [nightly-regression.yml](.github/workflows/nightly-regression.yml)、[deep-integration.config.mjs](scripts/ci/deep-integration.config.mjs) 和 [run-debt-pg.mjs](scripts/ci/run-debt-pg.mjs)。机外运行探测见 [heartbeat-sentinel.yml](.github/workflows/heartbeat-sentinel.yml)：生产健康与定时回归活性不等于 PR 验收，它们也不等于旧自主开发编排。最近是否成功、告警是否投递须读真实 Actions、Issue 与推送记录。

正式已登记 Workflow 的按需发布验证由主 CI 中 `foundation-release-verification` 入口执行，报告见 [pilot-release-verification.mjs](scripts/ci/pilot-release-verification.mjs)。没有报告与真实产出，不以文件存在宣称发布就绪。

## 执行身份、镜像与资源保护

自动发布在同一真实发布锁内核对原生容器/镜像身份、目标属于 main 及现役 SHA 到目标的祖先关系，见 [release-order.mjs](scripts/brain-image-retention/release-order.mjs)。旧、分叉、未知或未合并目标不能进入部署副作用；显式回滚仍走原有独立恢复入口。

公共目录的 current version、机器身份、授权 scope 与过期时间由 [directory.js](packages/brain/src/execution-directory/directory.js) 核对；没有有效快照或授权时不得用旧固定节点列表兜底。

原生任务链见 [native-agent-executor.js](packages/brain/src/native-agent-executor.js)、[native-agent-transport.js](packages/brain/src/lib/native-agent-transport.js) 与 [native-agent worker](packages/brain/scripts/native-agent/worker.mjs)：固定代码 bundle、进程身份、停止和清理证据是其边界，不能与 canonical Docker runner 的镜像身份混为一谈。

canonical runner 的配置真身见 [node-profile.js](packages/brain/src/orchestrator/fleet-node/node-profile.js) 和 [fleet-node-profiles.json](packages/brain/config/fleet-node-profiles.json)；镜像摘要、Worker/Codex 版本及安装配置互锁由 [canonical-pin-consistency.test.sh](packages/brain/scripts/fleet-worker/canonical-pin-consistency.test.sh) 校验。本文不复制易漂移的重钉摘要流水账。配置有互锁不表示近期实际部署或准入成功。

受管脚本与 App Server 的隔离入口见 [script-managed-executor.js](packages/brain/src/script-managed-executor.js)、[app-server/controller.js](packages/brain/src/app-server/controller.js)。节点准入见 [node-admission.js](packages/brain/src/orchestrator/fleet-node/node-admission.js)。是否仍在生产使用某个 surface、Worker 或 baseline proof 需要运行账核对；不能因历史 Harness 名称退役而删除共享准入保护。

候选快照与发布资源身份核对见 [brain-snapshot.sh](scripts/lib/brain-snapshot.sh)、[brain-staging.sh](scripts/lib/brain-staging.sh)。镜像回收实现见 [brain-image-retention](scripts/brain-image-retention)，私有 PostgreSQL 回归资源见 [private-pg-backend.mjs](scripts/ci/private-pg-backend.mjs) 与 [private-pg-contract.mjs](scripts/ci/private-pg-contract.mjs)。清理只处理可核对归属的本轮资源，错误或未知身份不能当作成功；不为测试操作生产容器或生产数据库。

## 变更与验收

Canvas 批量混剪使用独立地图范围 `zenithjoy-toonflow`。有头编码路由和影响合同共同读取现役 `video_batch_remix` 的固定 Git 源码切片、不可变图和回归断言绑定。登记协议只接受固定来源，基线后的候选改动以同仓 Git 比较核验。

版本真身为 [packages/brain/package.json](packages/brain/package.json)。[check-version-sync.sh](scripts/check-version-sync.sh) 核 Brain lock、版本清单与本文首条版本；版本变动还需同步根 workspace lock 对应项。本文只保留一个当前 Brain 版本。

开发边界见 [AGENTS.md](AGENTS.md) 与 [.agent-knowledge/dev.md](.agent-knowledge/dev.md)。Brain 交付检查代码事实与版本一致性。测试须执行真实入口与业务断言，关键缺陷保留能触发失败的回归；删去退役专属测试时先核消费者，不删仍活跃的共享保护。

DEFINITION 是受治理的文档；走实现验证入口时，变更后的来源 SHA、完整字节摘要及独立检查记录由 [implementation-ci-governance.js](packages/brain/src/lib/implementation-ci-governance.js) 和 [registry-lint.mjs](scripts/ci/registry-lint.mjs) 处理；历史证据仍绑定原 Git SHA，不改写历史摘要。实际生效的规则保留在执行现场，本文提供事实与源码导航。

冻结的 executor.actor 选择只读兼容；已有顶层 actor 时必须同值，原 claim、候选与凭证身份保持一致，原 DoD 不归一化或改写。
