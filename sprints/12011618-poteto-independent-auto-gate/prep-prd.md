# Bug PrepPRD：接入 P-Stack 独立验收自动触发并验证门禁

## 症状

同仓 main PR 的独立 Poteto 验收只能由 `workflow_dispatch` 人工启动；PR 事件早于 Brain 候选回执时，现有脚本还会立即启动 QA 并把正常 409 竞态误判为不可用。常规编码任务缺少受保护验收覆盖时也没有可操作的缺口原因。

## 根因假设

独立工作流没有订阅 PR 生命周期事件，现有测试反而锁死了人工触发。核验脚本没有区分“候选尚未就绪”和不可验错误，也没有对候选就绪做有界轮询；受保护用例清单只覆盖人工登记案例，未形成安全的常规任务验收入口。

## 关联上下文

- 相关 Journey/Ability：统一 Cecelia Coding Pathway 到 Poteto P-Stack
- 相关 Issue：生产 1.445.369 的影子试验 #7098 已有历史成功回执
- 相关历史决策：父任务 a593a0b1-4e7a-40c0-ae12-f9e1a58f66d2 的独立验收候选与主线门禁记录

## 修法

让独立工作流使用 `pull_request_target` 自动覆盖 opened、synchronize、reopened、ready_for_review 与改投 main，只检出可信 base SHA；固定 repo/PR/base/head，拒绝 draft、fork、缺证、错身份、错版本及过期提交。对候选回执晚到做有界轮询，只在明确候选就绪后启动一次独立 Team6 QA。把常规编码任务映射到受保护、不可由候选注入的验收入口，缺覆盖时返回具体 criterion 原因。主线规则集保持不变。

独立审查续修：受保护清单权威绑定 repo + criterion + case，issuer 不采信开发证据指定的 case；无受信 after_merge 授权的 stage pending 仍实际验收。Worker 发布时须同时保护 launcher、probe、fixture 与清单，先兼容读取现役已验签 v1（criterion-only）记录，再发布 v2 显式映射。探针只从核验过的同仓 GitHub origin 无凭据同步精确 BASE/HEAD SHA，并仅在无网络只读容器执行候选归档。

## Regression Test 计划

先修改现有 workflow 与核验脚本测试，使旧的 manual-only 工作流、立即 start 的竞态处理和缺覆盖泛化错误稳定报红；再实施最小修复。回归永久接入当前 CI，并通过故意恢复旧事件/旧轮询行为验证守卫确实报红。

## 验收标准

- [ ] failing test 先 commit（commit-1）
- [ ] 修复代码让 test 变绿（commit-2）
- [ ] 已为本 bug 配 proven-to-fire 守卫（亲眼看它报红过一次）
- [ ] 同仓人类与 Dependabot 无豁免走相同独立验收；draft 与跨仓拒绝
- [ ] 缺覆盖、空回执、错身份、错版本、旧 base/head 明确失败
- [ ] 无关合法 case 不能验证其他 criterion；现役 v1 criterion-only 清单持续可用
- [ ] Worker 保护发布计划覆盖 launcher/probe/fixture/manifest 的兼容顺序和实物版本读回
- [ ] BASE/HEAD 从已验证同仓 GitHub origin 自动同步固定 SHA，有凭据上下文不执行候选
- [ ] 真实 PR 验证正反例及更新提交失效，CI 全绿并合并
