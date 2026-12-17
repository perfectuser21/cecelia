export type Category = 'A' | 'B' | 'C' | 'D';

export interface TaskDef {
  task_type: string;
  location: string;
  skill: string;
  desc: string;
  editable?: boolean;        // C类动态任务（切换机器）
  editableExecutor?: boolean; // B类任务（切换 executor：Claude Code / Codex）
}

export const TASKS_BY_CATEGORY: Record<Category, TaskDef[]> = {
  A: [
    { task_type: 'dev', location: 'us', skill: '/dev', desc: '主力开发，Opus + /dev 全流程' },
  ],
  B: [
    { task_type: 'initiative_execute',  location: 'us', skill: '/dev',                desc: 'Initiative 执行，/dev 全流程',          editableExecutor: true },
    { task_type: 'initiative_plan',     location: 'us', skill: '/decomp',             desc: 'Initiative 规划，读现有代码',            editableExecutor: true },
    { task_type: 'initiative_verify',   location: 'us', skill: '/arch-review verify', desc: 'Initiative 验收，核查代码实现',          editableExecutor: true },
    { task_type: 'intent_expand',       location: 'us', skill: '/intent-expand',      desc: '意图扩展，读 Brain DB 补全 PRD',        editableExecutor: true },
    { task_type: 'pipeline_rescue',     location: 'us', skill: '/dev',                desc: 'Pipeline 救援，读 .dev-mode + worktree', editableExecutor: true },
    { task_type: 'code_review',         location: 'us', skill: '/code-review',        desc: '代码审查，读代码上下文',                editableExecutor: true },
    { task_type: 'code_review_gate',    location: 'us', skill: '/code-review-gate',   desc: '代码质量门禁（push 前审查）',           editableExecutor: true },
    { task_type: 'prd_review',          location: 'us', skill: '/prd-review',         desc: 'PRD 审查',                              editableExecutor: true },
    { task_type: 'spec_review',         location: 'us', skill: '/spec-review',        desc: 'Spec 审查',                             editableExecutor: true },
    { task_type: 'initiative_review',   location: 'us', skill: '/initiative-review',  desc: 'Initiative 整体审查',                   editableExecutor: true },
    { task_type: 'decomp_review',       location: 'us', skill: '/decomp-check',       desc: '拆解审查（Vivian 角色）',               editableExecutor: true },
    { task_type: 'architecture_design', location: 'us', skill: '/architect design',   desc: '架构设计，读代码',                      editableExecutor: true },
    { task_type: 'architecture_scan',   location: 'us', skill: '/architect scan',     desc: '系统扫描，读代码',                      editableExecutor: true },
    { task_type: 'arch_review',         location: 'us', skill: '/arch-review review', desc: '架构巡检，读代码',                      editableExecutor: true },
    { task_type: 'dept_heartbeat',      location: 'us', skill: '/cecelia',            desc: '部门心跳',                              editableExecutor: true },
  ],
  C: [
    // 所有 C类任务均可编辑（editable: true），UPSERT 写 DB
    { task_type: 'codex_dev',          location: 'xian', skill: '/dev',              desc: 'Codex /dev，runner.sh 执行',          editable: true },
    { task_type: 'codex_qa',           location: 'xian', skill: '/codex',            desc: 'Codex 免疫检查',                      editable: true },
    { task_type: 'codex_playwright',   location: 'xian', skill: '/playwright',       desc: 'Playwright 自动化 → CDP 控制西安PC', editable: true },
    { task_type: 'codex_test_gen',     location: 'xian', skill: '/codex-test-gen',   desc: '自动生成测试',                        editable: true },
    { task_type: 'pr_review',          location: 'xian', skill: '/review',           desc: '异步 PR 审查（独立账号）',            editable: true },
    { task_type: 'suggestion_plan',    location: 'xian', skill: '/plan',             desc: '层级识别',                           editable: true },
    { task_type: 'strategy_session',   location: 'xian', skill: '/strategy-session', desc: '战略会议',                           editable: true },
    { task_type: 'knowledge',          location: 'xian', skill: '/knowledge',        desc: '知识记录',                           editable: true },
    { task_type: 'scope_plan',         location: 'xian', skill: '/decomp',           desc: 'Scope 规划',                         editable: true },
    { task_type: 'project_plan',       location: 'xian', skill: '/decomp',           desc: 'Project 规划',                       editable: true },
  ],
  D: [
    { task_type: 'explore',  location: 'hk', skill: '/explore',  desc: '快速调研（MiniMax）' },
    { task_type: 'talk',     location: 'hk', skill: '/cecelia',  desc: '对话（MiniMax）' },
    { task_type: 'research', location: 'hk', skill: '/research', desc: '深度调研（MiniMax）' },
    { task_type: 'data',     location: 'hk', skill: '/sync-hk',  desc: '数据处理（N8N）' },
  ],
};
