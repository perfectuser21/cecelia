// 仅匹配企业已经登记的字面短语。配置里的文字不作为正则表达式执行。
const normalize = value => value.normalize('NFKC').trim()
const fold = value => normalize(value).toLowerCase()

export function matchWorkflow(workflows, title) {
  const text = fold(title)
  if (/不|无需|暂停|取消|停止|禁止|别|勿|是否|能否|可否|可以吗|吗|么|如何|怎么|试算|预览|演练|模拟|明天|后天|下周|稍后|等到|延后|定时|暂缓|[?？]/u.test(text)) {
    throw new Error('任务包含否定或疑问，请改为明确的执行描述')
  }
  const matches = workflows.filter(w => w.phrases?.some(p => fold(p) && text.includes(fold(p))))
  if (!matches.length) throw new Error('未匹配到已注册流程，请补充任务描述')
  if (matches.length > 1) throw new Error('匹配到多个流程，请每张任务只描述一个流程')
  return matches[0]
}

function convert(field, value) {
  const text = normalize(value)
  if (field.type === 'integer') {
    if (!/^-?\d+$/u.test(text) || !Number.isSafeInteger(Number(text))) {
      throw new Error(field.label + '需要填写整数')
    }
    return Number(text)
  }
  if (field.type === 'choice') {
    const keys = Object.keys(field.options).filter(key => fold(key) === fold(text))
    if (keys.length !== 1) throw new Error(field.label + '请从给定选项中选择一项')
    return field.options[keys[0]]
  }
  return value.trim()
}

function fromTitle(field, text) {
  const values = new Set()
  const suffixes = (field.suffixes ?? []).map(normalize)
  if (field.type === 'choice') {
    for (const key of Object.keys(field.options)) {
      if (fold(text).includes(fold(key))) values.add(convert(field, key))
    }
  }
  for (const prefix of new Set([field.label, ...(field.prefixes ?? [])].map(normalize))) {
    if (!prefix) continue
    for (const rest of text.split(prefix).slice(1)) {
      let part = rest.replace(/^\s*[:=]?\s*/u, '').split(/[,;。！!\n]/u)[0].trim()
      for (const suffix of suffixes) part = part.split(suffix)[0].trim()
      if (!part) throw new Error(field.label + '缺少值')
      values.add(convert(field, part))
    }
  }
  if (field.type === 'integer') {
    for (const suffix of suffixes) {
      for (const before of text.split(suffix).slice(0, -1)) {
        const number = before.match(/([+\-\d.]+)\s*$/u)
        if (number) values.add(convert(field, number[1]))
      }
    }
  }
  if (values.size > 1) throw new Error(field.label + '出现多个值，请明确本次参数')
  return [...values][0]
}

function hint(field) {
  const parts = [field.label, field.required ? '必填' : '选填']
  if (field.type === 'choice') parts.push(Object.keys(field.options).join(' / '))
  if (field.type === 'integer') parts.push('整数')
  if (field.min != null) parts.push('最小 ' + field.min)
  if (field.max != null) parts.push('最大 ' + field.max)
  return '· ' + parts.join('，')
}

export function renderFields(workflow, input) {
  const fields = workflow.fields ?? []
  return [
    ...fields.map(field => {
      let value = field.path.split('.').reduce((obj, key) => obj?.[key], input)
      if (field.type === 'choice') value = Object.keys(field.options).find(k => field.options[k] === value)
      if (/[\r\n]/u.test(String(value))) throw new Error('参数值请填写在一行内')
      return field.label + '：' + (value ?? '')
    }),
    ...fields.map(hint),
  ].join('\n')
}

export function readFields(workflow, title, body = '') {
  const fields = workflow.fields ?? []
  const overrides = {}
  if (!body.trim()) {
    const text = normalize(title)
    for (const field of fields) {
      const value = fromTitle(field, text)
      if (value !== undefined) overrides[field.path] = value
    }
    return overrides
  }
  // 正文完成预填后是唯一参数来源，清空的项不能再从标题中补回。
  const seen = new Set()
  const hints = new Set(fields.map(hint))
  for (const line of body.split('\n').map(s => s.trim())) {
    if (!line || hints.has(line)) continue
    const pair = line.match(/^([^:：]+)[:：](.*)$/u)
    const matches = fields.filter(f => pair && f.label === pair[1].trim())
    if (matches.length !== 1) throw new Error('任务正文请按表单逐行填写已登记的参数')
    const field = matches[0]
    if (seen.has(field.path)) throw new Error(field.label + '重复填写')
    seen.add(field.path)
    if (pair[2].trim()) overrides[field.path] = convert(field, pair[2])
  }
  return overrides
}
