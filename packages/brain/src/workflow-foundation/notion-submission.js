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
      if (!(Date.parse(created) >= Date.parse(source.since))) throw Error('intake_not_active')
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
            return { retry: autoPage, reason: '自动委派后的参数或策略有变化，请核对正文后将状态改为「委派」。' }
          }
        }
        if (!plan.ready) return { reason: 'Workflow 未派发：' + plan.message }
        const { workflow_id, release_id, defaults } = source.workflows.find(w => w.key === key)
        // 固定绑定只从受管配置取得，不能将员工正文提升为受信字段。
        const { binding_key, ...fields } = plan.input
        if (binding_key !== defaults?.binding_key) throw Error('intake_binding_invalid')
        return { title, key, body: JSON.stringify(fields),
          expected: { workflow_id, release_id, binding_key, tenant_id: source.tenant_id } }
      } catch {
        return { reason: 'Workflow 未派发：请核对中文任务正文中的参数、选项和取值范围。' }
      }
    },
  }
}

// 保留双向关联及原幂等键。只撤销系统生成的自动标记，不覆盖员工修改。
export async function requestReconfirmation({ retry, reason }, request) {
  const path = '/pages/' + retry.id
  const page = await request(path, 'GET')
  const p = page.properties
  const plain = parts => parts?.map(part => part.plain_text).join('')
  if (page.archived || page.in_trash || page.id !== retry.id || p.状态?.status?.name !== '委派'
    || plain(p.OpenClaw任务号?.rich_text) !== retry.taskNo || plain(p.备注?.rich_text) !== retry.remark
    || !/^\[workflow:[A-Za-z0-9._-]+\] \[intake-draft:[0-9a-f]{64}\] \[intake-auto\]$/.test(retry.remark)) return false
  const text = content => ({ rich_text: [{ type: 'text', text: { content } }] })
  await request(path, 'PATCH', { properties: {
    状态: { status: { name: '收集' } },
    备注: text(retry.remark.replace(' [intake-auto]', '')),
    OpenClaw结果: text(reason),
  } })
  return true
}
