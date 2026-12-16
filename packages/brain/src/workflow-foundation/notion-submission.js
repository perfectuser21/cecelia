import { draftDigest } from './notion-intake-drafts.js'
import { humanPlan, sourceFor, sourceTenantFor } from './enterprise-intake.js'
import { matchWorkflow } from './intake-language.js'

// 草稿仅用于展示。正式委派重新读中文原页，最终版本以受管机器的实际发布观测为准。
export function enterpriseSubmission(database, env, infer = false) {
  let source
  try {
    source = sourceFor(database, sourceTenantFor(database, env), env)
  } catch {
    return { invalid: true }
  }
  if (!source) return null
  let title, key, autoPage
  return {
    infer,
    select(zh, marker, selected, created) {
      if (!(Date.parse(created) >= Date.parse(source.since))) throw Error("intake_not_active")
      title = zh.title.trim()
      if (zh.remark.includes('[intake-auto]')) autoPage = zh
      const generated = zh.remark.includes('[intake-draft:')
      key = (!generated && marker?.key) || selected?.key || matchWorkflow(source.workflows, title).key
      if (!source.workflows.some(w => w.key === key)) throw Error('intake_workflow_unknown')
      return key
    },
    confirm(body) {
      try {
        const plan = humanPlan(source, title, body, key)
        if (autoPage) {
          const hash = draftDigest([source.tenant_id, autoPage.id, title, key, body, plan.input])
          if (plan.mode !== 'auto' || !autoPage.remark.includes(`[intake-draft:${hash}]`)) {
            return { reason: 'Workflow 未派发：自动委派后的参数或策略有变化，请重新确认。' }
          }
        }
        if (!plan.ready) return { reason: 'Workflow 未派发：' + plan.message }
        const { workflow_id, release_id } = source.workflows.find(w => w.key === key)
        return { title, key, body: JSON.stringify(plan.input),
          expected: { workflow_id, release_id, tenant_id: source.tenant_id } }
      } catch {
        return { reason: 'Workflow 未派发：请核对中文任务正文中的参数、选项和取值范围。' }
      }
    },
  }
}
