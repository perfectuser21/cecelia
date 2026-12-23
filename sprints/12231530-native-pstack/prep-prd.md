# 原生 P-Stack 交付

用户要求清除重复 P-Stack 编排。仅 Cecelia，GP-Anchor: none(infra)。中央技能任务 b6fd84a1-d3b0-414e-9e03-520103282fb9 正并行实施，先在本仓做回归和提示词去重，不要阻塞于等中央。packages/brain/scripts/codex-bridge/runner.sh 初启/受管/恢复等实际路径均按固定 P-Stack Babysit 原生 watch-pr 与 Shipping，不再等待团队 MERGE_READY 或要求重复看护，保留原单执行权、写回和受管 request_merge 宿主边界，不给新审批权，不动业务 Worker。排查其他实际依赖。必须等该中央任务验收合并后，将 .skills-source.json 仅指向该任务合并后的固定版本，核对 loader 摘要并验证，不能用浮动版本。遵守 DevGate、版本同步和测试规则。独立验证、正常 CI、走受保护 PR。禁止改保护、客户数据或自建替代门禁。 当前先到 PR 与验证，不合并，生产切换由原负责人另行核实。

## 验收
- 守卫覆盖新建、受管和恢复三条真实指令，不要求团队就绪口令
- 中央正式发布固定、业务和宿主边界不变，验证干净发行
- 按受保护主线正常 CI 和独立验证，按当前授权边界交付
