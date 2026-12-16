import { expect, it } from 'vitest'
import { matchWorkflow, readFields, renderFields } from './intake-language.js'

const workflow = {
  key: 'search', phrases: ['搜索抖音', '找视频'],
  fields: [
    { path: 'business.keyword', label: '关键词', type: 'text', required: true, prefixes: ['关于'], suffixes: ['的视频'] },
    { path: 'business.period', label: '周期', type: 'choice', options: { 近半年: 'half', 近一个月: 'month' } },
    { path: 'business.count', label: '数量', type: 'integer', prefixes: ['尝试'], suffixes: ['条'], min: 1, max: 100 },
  ],
}
const title = '搜索抖音近一个月关于AI办公的视频，尝试２０条'
const values = { 'business.keyword': 'AI办公', 'business.period': 'month', 'business.count': 20 }

it('标题只在给定范围内唯一匹配，按字段定义提取', () => {
  expect(matchWorkflow([workflow], title)).toBe(workflow)
  expect(readFields(workflow, title)).toEqual(values)
  expect(readFields(workflow, '找视频，关键词：西安，数量=10')).toEqual({
    'business.keyword': '西安', 'business.count': 10,
  })
  expect(readFields(workflow, '找视频 33条')).toEqual({ 'business.count': 33 })
})

it('不自动选取未知、否定、多义流程或多值字段', () => {
  const scopes = [workflow, { phrases: ['发消息'] }]
  for (const text of ['今天有雨', '不要找视频', '不找视频', '先找视频再发消息', '取消搜索抖音', '停止找视频']) {
    expect(() => matchWorkflow(scopes, text)).toThrow()
  }
  for (const text of ['找视频近半年或近一个月', '找视频，数量10，数量20', '找视频，数量十', '找视频，数量2.5']) {
    expect(() => readFields(workflow, text)).toThrow()
  }
})

it('中文表单显示选项并且编辑优先，不展示未声明的默认值', () => {
  const form = renderFields(workflow, { business: { keyword: 'AI办公', period: 'month', count: 20 }, hidden: 'secret' })
  expect(form).toContain('关键词：AI办公')
  expect(form).toContain('近半年')
  expect(form).not.toContain('secret')
  expect(readFields(workflow, title, form.replace('数量：20', '数量：12'))).toEqual({ ...values, 'business.count': 12 })
  expect(readFields(workflow, title, form.replace('关键词：AI办公', '关键词：'))).not.toHaveProperty('business.keyword')
  for (const body of ['数量：10\n数量：20', '数量：2.3', '周期：近三年', '租户：x']) {
    expect(() => readFields(workflow, title, body)).toThrow()
  }
})

it.each(['先别找视频', '是否找视频', '找视频吗', '明天再找视频', '只试算找视频'])('拒绝非执行意图 %s', title => {
  expect(() => matchWorkflow([workflow], title)).toThrow()
})
