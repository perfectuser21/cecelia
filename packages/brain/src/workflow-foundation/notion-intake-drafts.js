import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readPageContent } from '../lib/notion-page-content.js';
import { sourceFor, sourceTenantFor, humanPlan } from './enterprise-intake.js';

const plain = parts => (parts ?? []).map(part => part.plain_text ?? part.text?.content ?? '').join('');
const text = content => ({ type: 'text', text: { content } });
const compact = id => String(id ?? '').replaceAll('-', '').toLowerCase();
const prefix = '【任务草稿】';
// Notion 的时间戳以分钟为粒度，等一个完整分钟之后再读取候选。
const quietMs = 2 * 60000;
const autoWindowMs = 15 * 60000;
export const draftDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const note = p => plain(p.备注?.rich_text);
const title = p => plain(p.名称?.title).trim();
const feedback = p => plain(p.OpenClaw结果?.rich_text);

function eligible(page, databaseId, since, now) {
  const p = page.properties;
  return compact(page.parent?.database_id) === compact(databaseId) && !page.archived && !page.in_trash
    && Date.parse(page.created_time) >= Date.parse(since) && Date.parse(page.last_edited_time) <= now - quietMs
    && p?.归档?.checkbox === false && p.状态?.status?.name === '收集'
    && p.OpenClaw任务号?.rich_text?.length === 0 && title(p)
    && (!feedback(p) || feedback(p).startsWith(prefix));
}

async function readBody(id, request) {
  let empty = true;
  const body = await readPageContent(id, {
    requireComplete: true,
    request: async path => {
      const result = await request(path);
      if (result.results.length || result.has_more) empty = false;
      return result;
    },
  });
  return { body, empty };
}

function canAuto(page, now) {
  const p = page.properties;
  return now - Date.parse(page.created_time) <= autoWindowMs && !feedback(p)
    && p.备注?.rich_text?.length === 0 && !p.备注.has_more
    && !/[[\]]/.test(title(p)) && !p.执行通道?.select && !p.使用账号?.rich_text?.length
    && ['执行 Agent / Workflow', '使用 Skill', 'AI 业务任务', '设备']
      .every(name => !p[name]?.relation?.length && !p[name]?.has_more);
}

function buildDraft(source, page, { body, empty }, now) {
  const p = page.properties;
  let plan;
  try {
    plan = humanPlan(source, title(p), body);
  } catch {
    return { hint: '请修改名称，写明单个已注册的任务类型，并检查正文参数。' };
  }
  if (!plan.key) return { hint: plan.message || '请修改名称，写明单个已注册的任务类型。' };
  const marker = note(p).match(/\[workflow:([^\]]+)\]/i);
  if (marker && marker[1] !== plan.key) return { hint: '名称与备注中的流程不一致，请核对后重新填写。' };
  const form = empty && !note(p).includes('[intake-draft:') ? plan.form : '';
  const auto = empty && plan.ready === true && plan.mode === 'auto' && canAuto(page, now);
  const hint = !plan.ready ? (plan.message || '请补全正文参数。')
    : auto ? '参数已齐，按预设自动委派。' : '请核对名称和正文参数，确认后将状态改为「委派」。';
  const hash = draftDigest([source.tenant_id, page.id, title(p), plan.key, form || body, plan.input]);
  return { form, auto, hint, tag: !marker && `[workflow:${plan.key}] [intake-draft:${hash}]${auto ? " [intake-auto]" : ""}` };
}

// 写入正文会更新编辑人和编辑时间。其他可编辑属性有变化就交给下一轮重新读取。
const editable = p => Object.fromEntries(Object.entries(p).filter(([, prop]) =>
  !['last_edited_time', 'last_edited_by', 'formula', 'rollup'].includes(prop.type)));

async function prepare(page, source, request, now, abandoned) {
  const p = page.properties;
  const { form, auto, hint, tag } = buildDraft(source, page, await readBody(page.id, request), now());
  const properties = {};
  if (prefix + hint !== feedback(p)) properties.OpenClaw结果 = { rich_text: [text(prefix + hint)] };
  if (tag && p.备注?.rich_text?.length < 25 && !p.备注.has_more) {
    const parts = p.备注.rich_text;
    // 仅回传 Notion 允许写入的文本字段，复杂引用和长备注保留原样。
    if (parts.every(part => part.type === 'text' && part.text)) {
      properties.备注 = { rich_text: [...parts.map(({ type, text, annotations }) => ({ type, text, annotations })),
        text((parts.length ? '\n' : '') + tag)] };
    }
  }
  if (!form && !Object.keys(properties).length) return 'steady';
  const path = `/pages/${page.id}`;
  const samePage = async (afterAppend = false) => {
    const live = await request(path);
    return !abandoned() && live.id === page.id && !live.archived && !live.in_trash
      && compact(live.parent?.database_id) === compact(page.parent.database_id)
      && (afterAppend || page.last_edited_time === live.last_edited_time)
      && isDeepStrictEqual(editable(live.properties), editable(p));
  };
  if (!await samePage()) return 'unchanged';
  if ((form || auto) && (!(await readBody(page.id, request)).empty || abandoned())) return 'unchanged';
  if (form) {
    const rich_text = form.match(/[\s\S]{1,950}/gu).map(text);
    await request(`/blocks/${page.id}/children`, 'PATCH', {
      children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text } }],
    });
    // 追加的响应可能丢失。正文一旦存在，下一轮只走人工确认，不重放追加或自动委派。
    if ((await readBody(page.id, request)).body !== form || !await samePage(true)) return 'unchanged';
  }
  if (auto && properties.备注) properties.状态 = { status: { name: '委派' } };
  if (abandoned() || !Object.keys(properties).length) return 'unchanged';
  await request(path, 'PATCH', { properties });
  return properties.状态 ? 'delegated' : 'drafted';
}

// 只记住已读回且无需改动的草稿。人改正文、策略变更或进程重启均重新核对。
const stableDrafts = new Map();
export async function syncIntakeDrafts({ databaseId, token, env, notionReq, queryAll, now = Date.now, abandoned = () => false }) {
  const source = sourceFor(databaseId, sourceTenantFor(databaseId, env), env);
  if (!source) return null;
  const since = Date.parse(env.QIUMI_SYNC_SINCE) > Date.parse(source.since) ? env.QIUMI_SYNC_SINCE : source.since;
  const filter = { and: [
    { property: '状态', status: { equals: '收集' } },
    { property: 'OpenClaw任务号', rich_text: { is_empty: true } },
    { property: '归档', checkbox: { equals: false } },
    { timestamp: 'created_time', created_time: { on_or_after: since } },
  ] };
  const pages = await queryAll(notionReq, token, databaseId, filter, [{ timestamp: 'last_edited_time', direction: 'descending' }]);
  const revision = draftDigest(source);
  const request = (...args) => notionReq(token, ...args);
  const stats = { unchanged: 0, drafted: 0, delegated: 0, errors: 0 };
  for (const page of pages) {
    if (abandoned()) break;
    if (!eligible(page, databaseId, since, now())) continue;
    const stamp = draftDigest([revision, page.last_edited_time, editable(page.properties)]);
    if (stableDrafts.get(page.id) === stamp) {
      stats.unchanged++;
      continue;
    }
    try {
      const result = await prepare(page, source, request, now, abandoned);
      if (result === 'steady') {
        if (stableDrafts.size >= 5000) stableDrafts.delete(stableDrafts.keys().next().value);
        stableDrafts.set(page.id, stamp);
        stats.unchanged++;
      } else stats[result]++;
    } catch {
      stats.errors++;
    }
  }
  return stats;
}
