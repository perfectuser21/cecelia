import { foundationError, onlyKeys, requireFoundation, UUID } from './foundation-validation.js'
import { matchWorkflow, readFields, renderFields } from './intake-language.js'

const config = ok => requireFoundation(ok, 'intake_config_invalid', 400)
const valid = ok => requireFoundation(ok, 'intake_input_invalid', 400)
const object = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const text = s => typeof s === 'string' && s.trim().length > 0
const db = id => String(id).replaceAll('-', '').toLowerCase()
const unique = list => new Set(list).size === list.length
const safe = name => !Object.hasOwn(Object.prototype, name) && name !== 'prototype'
const identity = /^(tenant|sourcetenant|company|organization|workflow|release|agent|machine|device|account|resource|phone|binding|database|sourcedatabase)(id|key|selection|serial|s)?$/i
const policy = /^(mode|policy|authorization|permissions|manager|human|coordination|autostart|autoexecute|approval|confirmed)$/i
function editable(name) {
  const normalized = name.replace(/[-_]/g, '')
  return /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name) && safe(name) &&
    !identity.test(normalized) && !policy.test(normalized)
}

export function sourceTenantFor(databaseId, env = process.env) {
  try {
    const map = JSON.parse(env.NOTION_TENANT_MAP || '{}')
    return map[databaseId] ?? map[String(databaseId).replaceAll('-', '')] ?? 'default'
  } catch {
    return 'default'
  }
}

function checkValue(field, value, check) {
  if (field.type === 'integer') {
    check(Number.isSafeInteger(value) && !(value < field.min || value > field.max))
  } else if (field.type === 'choice') {
    check(Object.values(field.options).includes(value))
  } else {
    check(text(value) && !/[\r\n]/.test(value))
  }
}

function checkField(field) {
  onlyKeys(field, ['path', 'label', 'type', 'prefixes', 'suffixes', 'options', 'required', 'min', 'max'])
  config(text(field.path) && field.path.split('.').every(editable))
  config(text(field.label) && field.label === field.label.trim() && !/[:：\r\n]/.test(field.label))
  config(field.required === undefined || typeof field.required === 'boolean')
  for (const list of [field.prefixes, field.suffixes]) {
    config(list === undefined || (Array.isArray(list) && list.every(text)))
  }
  config(['text', 'integer', 'choice'].includes(field.type))
  if (field.type === 'choice') {
    config(object(field.options) && Object.keys(field.options).length > 0 &&
      Object.entries(field.options).every(([key, value]) => safe(key) && text(key) && text(value)) &&
      unique(Object.values(field.options)))
  } else config(field.options === undefined)
  for (const n of [field.min, field.max]) {
    config(n === undefined || (field.type === 'integer' && Number.isSafeInteger(n)))
  }
  config(!(field.min > field.max))
}

function checkDefaults(value) {
  if (Array.isArray(value)) value.forEach(checkDefaults)
  if (object(value)) {
    for (const [key, child] of Object.entries(value)) {
      config(safe(key))
      checkDefaults(child)
    }
  }
}

function checkWorkflow(w) {
  onlyKeys(w, ['key', 'workflow_id', 'release_id', 'manager', 'human', 'defaults', 'phrases', 'fields'])
  config(text(w.key) && safe(w.key) && /^[a-zA-Z0-9._-]{1,100}$/.test(w.key))
  config([w.workflow_id, w.release_id].every(id => text(id) && UUID.test(id)))
  config([w.manager, w.human].every(mode => mode === undefined || ['confirm', 'auto'].includes(mode)))
  config(Array.isArray(w.phrases) && w.phrases.length && w.phrases.every(text))
  config(Array.isArray(w.fields) && (w.defaults === undefined || object(w.defaults)))
  checkDefaults(w.defaults)
  w.fields.forEach(checkField)
  const paths = w.fields.map(f => f.path)
  config(unique(paths) && unique(w.fields.map(f => f.label)))
  for (const field of w.fields) {
    config(!paths.some(p => p.startsWith(field.path + '.')))
    let value = w.defaults
    for (const name of field.path.split('.')) {
      if (value === undefined) break
      config(object(value))
      value = value[name]
    }
    if (value !== undefined) checkValue(field, value, config)
  }
}

function sources(env) {
  if (env.CECELIA_ENTERPRISE_INTAKE === undefined) return []
  let rows
  try {
    rows = JSON.parse(env.CECELIA_ENTERPRISE_INTAKE)
  } catch {
    throw foundationError('intake_config_invalid', 400)
  }
  config(Array.isArray(rows))
  for (const row of rows) {
    onlyKeys(row, ['source_database_id', 'source_tenant_id', 'tenant_id', 'since', 'workflows'])
    config(text(row.source_database_id) && /^[a-f0-9]{32}$/.test(db(row.source_database_id)))
    config(text(row.source_tenant_id) && text(row.tenant_id))
    config(text(row.since) && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(row.since) && Number.isFinite(Date.parse(row.since)))
    config(Array.isArray(row.workflows) && row.workflows.length)
    row.workflows.forEach(checkWorkflow)
    config(unique(row.workflows.map(w => w.key)) && unique(row.workflows.map(w => w.workflow_id)))
    config(unique(row.workflows.flatMap(w => w.phrases.map(p => p.normalize('NFKC').trim().toLowerCase()))))
  }
  config(unique(rows.map(r => db(r.source_database_id))) && unique(rows.map(r => r.tenant_id)))
  return rows
}

export function sourceFor(databaseId, sourceTenant, env = process.env) {
  const row = sources(env).find(r => db(r.source_database_id) === db(databaseId))
  if (!row) return null
  requireFoundation(row.source_tenant_id === sourceTenant, 'intake_source_mismatch')
  return row
}

function flatten(input, out = {}, prefix = '') {
  valid(object(input) && (!prefix || Object.keys(input).length))
  for (const [key, value] of Object.entries(input)) {
    valid(safe(key) && !key.includes('.'))
    const path = prefix + key
    if (object(value)) flatten(value, out, path + '.')
    else out[path] = value
  }
  return out
}

function merge(w, overrides) {
  const input = structuredClone(w.defaults ?? {})
  for (const [path, value] of Object.entries(overrides)) {
    const field = w.fields.find(f => f.path === path)
    valid(field)
    checkValue(field, value, valid)
    const names = path.split('.')
    const leaf = names.pop()
    let target = input
    for (const name of names) {
      target[name] ??= {}
      target = target[name]
    }
    target[leaf] = value
  }
  const missing = w.fields.filter(f => f.required && f.path.split('.').reduce((v, key) => v?.[key], input) === undefined)
  return { input, missing }
}

function managerWorkflow(tenantId, role, env) {
  const source = sources(env).find(row => row.tenant_id === tenantId)
  if (!source) return null
  requireFoundation(Date.parse(source.since) <= Date.now(), 'intake_not_active')
  const w = source.workflows.find(w => w.workflow_id === role?.workflow_id && w.release_id === role?.release_id)
  requireFoundation(w, 'intake_workflow_unknown')
  return w
}

export function managerFields(tenantId, role, env = process.env) {
  return managerWorkflow(tenantId, role, env)?.fields ?? null
}

export function managerPlan(tenantId, role, overrides = {}, env = process.env) {
  const w = managerWorkflow(tenantId, role, env)
  if (!w) return null
  const { input, missing } = merge(w, flatten(overrides))
  requireFoundation(!missing.length, 'intake_required_missing')
  return { key: w.key, mode: w.manager ?? 'confirm', input }
}

export function humanPlan(source, title, body = '', explicitKey) {
  const w = explicitKey ? source.workflows.find(w => w.key === explicitKey) : matchWorkflow(source.workflows, title)
  requireFoundation(w, 'intake_workflow_unknown')
  let fields
  if (/^\s*[[{]/.test(body)) {
    requireFoundation(explicitKey, 'intake_key_required')
    try {
      fields = flatten(JSON.parse(body))
    } catch {
      throw foundationError('intake_input_invalid', 400)
    }
  } else fields = readFields(w, title, body)
  const { input, missing } = merge(w, fields)
  return {
    key: w.key, mode: w.human ?? 'confirm', input, form: renderFields(w, input),
    ready: !missing.length, message: missing.length ? '请补充' + missing.map(f => f.label).join('、') : '',
  }
}
