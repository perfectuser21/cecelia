import { syncIntakeDrafts } from './workflow-foundation/notion-intake-drafts.js';
import { modeLines } from './workflow-foundation/notion-mode-projection.js';
/**
 * notion-gtd-sync.js — 秋米中文 GTD 表 ↔ 英文 Tasks 库 双向同步（决策 b8abd28c，PR2 入口刀）
 *
 * 人从 Notion 进、机器从 Brain 进、Notion 永远是投影。
 *  - zh→en：中文「委派 ∧ 任务号空 ∧ 未归档 ∧ 创建时间≥since」→ 英文库建行（Description 前缀 [zh:<id32>]）
 *           → 中文任务号写 en:<id32> 占位（谁先写谁赢，与旧 us-vps 脚本并存期互斥）
 *  - 入账：普通英文 Delegated 严格读取完整正文 → Brain qiumi_task，无需内部标记；不复制中文页。
 *  - 回写/急停（Task 5）：pushQiumiStatus / applyOwnerStops
 * 铁律：收集页仅在企业入口启用后单独处理；中文「下一个行动/阻塞」永不写、除急停外永不读（ZH_QUERY_FILTER 只含 委派）；
 *       「淘汰」仅在 Brain 任务已 cancelled 时回写，急停读到已终态任务的淘汰页不再触发变更（见 lib/qiumi-status-map.js 文件头）。
 * 页 id 只放 payload，不碰 tasks.notion_id（canonical 投影 projection/notion.js 会覆盖它）。
 */
import { notionReq as defaultNotionReq, getToken } from './recurring-notion-sync.js';
import { pullNotionTasks, fetchNotionPageContent } from './notion-push-sync.js';
import {pushEnglishTask, readEnglishControls, acknowledgeEnglishControls, resultTextOf} from './lib/notion-english-task-sync.js';
export {resultTextOf} from './lib/notion-english-task-sync.js';
import { withBackoff } from './lib/notion-backoff.js';
import { activityProgressOf, preflightBlockOf, publicFoundationFailureOf, verifiedNativeResult } from './lib/notion-activity-progress.js';
import { syncTaskProgress } from './projection/task-progress.js';
import { standaloneWorkerSourceList } from './workflow-foundation/standalone-source.js';
import { NOTION_FOUNDATION_SOURCE } from './workflow-foundation/registry.js';
import {
  QIUMI_STATUS_MAP, ZH_HUMAN_ONLY_STATUSES, OWNER_HOLD_REASON, zhPriorityToBrain, zhWriteFor, enStatusFor,
} from './lib/qiumi-status-map.js';
import { applyOwnerChanges, OWNER_STOP_FILTERS } from './lib/qiumi-owner-stops.js';
import { rerouteUnresolvedDevices } from './lib/qiumi-device-reroute.js';
export { OWNER_STOP_FILTERS } from './lib/qiumi-owner-stops.js';
import { isFuture, sameInstant, scheduledNote, deviceBusyNote, deviceBusyExpiredNote } from './lib/qiumi-schedule.js';
import { DEVICE_BUSY_EXPIRED_REASON } from './lib/qiumi-device-busy.js';

export const GTD_DB_ID = process.env.NOTION_GTD_DB_ID || 'c69c40c2-ba63-8271-badf-01c5410d8929';
export const EN_TASKS_DB = 'd5bc40c2-ba63-82ef-965a-8153b7ad81a0';

export const ZH_MARK_RE = /\[zh:([0-9a-f]{32})\]/;
export const EN_MARK_RE = /\[en:([0-9a-f]{32})\]/;
export const EN_NATIVE_MARK = '[en-native]';
export const BRAIN_MARK_RE = /brain:([0-9a-f-]{36})/;
/** OpenClaw 排单派发回执（dispatchOpenClawFromNotion 注入的 run id）——这类行是英文库自有工作流，不是待回填的原生行 */
export const OPC_RUN_MARK_RE = /run:notion-/;

export const id32 = (id) => String(id || '').replace(/-/g, '').toLowerCase();
const text = (content) => [{ type: 'text', text: { content: String(content ?? '').slice(0, 1900) } }];
const plain = (arr) => (arr ?? []).map((t) => t.plain_text ?? t.text?.content ?? '').join('').trim();
const rel = (p) => (p?.relation ?? []).map((r) => r.id);

/** 只查「委派」——人工态与系统写的状态（排队中/受阻/失败/推迟…）从不进这个 filter（变异守卫钉住） */
export const ZH_QUERY_FILTER = Object.freeze({
  and: [
    { property: '状态', status: { equals: '委派' } },
    { property: 'OpenClaw任务号', rich_text: { is_empty: true } },
    { property: '归档', checkbox: { equals: false } },
  ],
});

export function parseZhPage(page) {
  const p = page?.properties ?? {};
  return {
    id: page.id,
    id32: id32(page.id),
    title: plain(p['名称']?.title),
    remark: plain(p['备注']?.rich_text),
    status: p['状态']?.status?.name ?? null,
    taskNo: plain(p['OpenClaw任务号']?.rich_text),
    priorityRaw: p['优先级']?.select?.name ?? null,
    priority: zhPriorityToBrain(p['优先级']?.select?.name),
    dueAt: p['预期完成日期']?.date?.start ?? null,
    // 预期开始时间 = 开始执行时间（旧列名「预期完成日期」改名前兜底）；预期结束时间 = 截止（决策 51c09285）
    startAt: p['预期开始时间']?.date?.start ?? p['预期完成日期']?.date?.start ?? null,
    endAt: p['预期结束时间']?.date?.start ?? null,
    delegatedBy: p['委派人']?.select?.name ?? null,
    createdById: page?.created_by?.id ?? null,
    channel: p['执行通道']?.select?.name ?? null,
    agentWorkflowIds: rel(p['执行 Agent / Workflow']),
    hasMoreAgentWorkflows: p['执行 Agent / Workflow']?.has_more === true,
    deviceIds: rel(p['设备']),
    hasMoreDevices: p['设备']?.has_more === true,
    platformAccount: plain(p['使用账号']?.rich_text),
    skillIds: rel(p['使用 Skill']),
    businessTaskIds: rel(p['AI 业务任务']),
    ownerIds: (p['负责人']?.people ?? []).map((u) => u.id),
    archived: p['归档']?.checkbox === true,
    createdAt: p['创建时间']?.created_time ?? page.created_time ?? null,
    lastEditedTime: page.last_edited_time ?? null,
  };
}

export function parseEnPage(page) {
  const p = page?.properties ?? {};
  const description = plain(p.Description?.rich_text);
  return {
    id: page.id,
    id32: id32(page.id),
    name: plain(p.Name?.title),
    description,
    status: p.Status?.status?.name ?? null,
    planDate: p['Plan Date']?.date?.start ?? null,
    planEnd: p['Plan Date']?.date?.end ?? null,
    delegatedBy: p['Delegated By']?.select?.name ?? null,
    zhId32: description.match(ZH_MARK_RE)?.[1] ?? null,
    enNative: description.includes(EN_NATIVE_MARK),
    brainTaskId: description.match(BRAIN_MARK_RE)?.[1] ?? null,
    opcDispatched: OPC_RUN_MARK_RE.test(description),
    createdAt: page.created_time ?? null,
    lastEditedTime: page.last_edited_time ?? null,
  };
}

export function buildEnPageFromZh(zh, pageContent = '') {
  const desc = [`[zh:${zh.id32}]`, zh.remark, pageContent].filter(Boolean).join(' ');
  const properties = {
    Name: { title: text(`[${zh.priority}] ${zh.title}`) },
    Description: { rich_text: text(desc) },
    Status: { status: { name: 'Delegated' } },
  };
  if (zh.startAt) properties['Plan Date'] = { date: { start: zh.startAt, ...(zh.endAt ? { end: zh.endAt } : {}) } };
  if (zh.delegatedBy) properties['Delegated By'] = { select: { name: zh.delegatedBy } };
  return { parent: { database_id: EN_TASKS_DB }, properties };
}

async function queryAll(notionReq, token, dbId, filter, sorts) {
  const results = [];
  let cursor = null;
  do {
    const body = { filter, page_size: 50 };
    if (sorts) body.sorts = sorts;
    if (cursor) body.start_cursor = cursor;
    const resp = await withBackoff(() => notionReq(token, `/databases/${dbId}/query`, 'POST', body));
    results.push(...(resp?.results ?? []));
    cursor = resp?.has_more ? resp.next_cursor : null;
  } while (cursor);
  return results;
}

/**
 * 按标记反查目标库里已存在的镜像行（page_size=1）。
 * 建行与"在源页打占位标记"是两次 Notion 请求、不可能原子：占位 PATCH 挂掉（429/网络/进程被杀）
 * 后源行仍满足 filter，下一轮会再建一行——同一条任务在目标库留两条，且两条都会各自入账。
 * 所以 POST 之前必须先按标记查一次：命中就只补写源页占位，把"非原子"收敛成幂等。
 */
async function findByMark(notionReq, token, dbId, property, mark) {
  const resp = await withBackoff(() => notionReq(token, `/databases/${dbId}/query`, 'POST', {
    page_size: 1, filter: { property, rich_text: { contains: mark } },
  }));
  return resp?.results?.[0] ?? null;
}

export async function syncZhToEn(pool, token, {
  notionReq = defaultNotionReq, fetchPageContent, now = () => new Date(), sinceIso = null,
} = {}) {
  const filter = { and: [...ZH_QUERY_FILTER.and] };
  if (sinceIso) filter.and.push({ timestamp: 'created_time', created_time: { on_or_after: sinceIso } });
  const pages = await queryAll(notionReq, token, GTD_DB_ID, filter);
  let created = 0; let skipped = 0; let repaired = 0;
  for (const page of pages) {
    const zh = parseZhPage(page);
    // 二次校验：filter 与真值不一致时以真值为准（并存期旧脚本可能刚写了任务号）
    if (zh.status !== '委派' || zh.taskNo || zh.archived || !zh.title
      || (sinceIso && zh.createdAt && zh.createdAt < sinceIso)) { skipped += 1; continue; }
    const mirrored = await findByMark(notionReq, token, EN_TASKS_DB, 'Description', `[zh:${zh.id32}]`);
    const stamp = (enId) => withBackoff(() => notionReq(token, `/pages/${zh.id}`, 'PATCH', {
      properties: { 'OpenClaw任务号': { rich_text: text(`en:${id32(enId)}`) } },
    }));
    if (mirrored) { await stamp(mirrored.id); repaired += 1; continue; }
    const content = fetchPageContent ? await fetchPageContent(token, zh.id) : '';
    const enPage = await withBackoff(() => notionReq(token, '/pages', 'POST', buildEnPageFromZh(zh, content)));
    await stamp(enPage.id);
    created += 1;
    void now;
  }
  return { created, skipped, repaired };
}

const ACTIVITY_DECLARATION_SQL = "COALESCE(payload->'workflow_activities', payload->'notion_cloud_publish'->'activities')";
const RECEIPT_FIELDS_SQL = `status, error_message, blocked_reason, blocked_detail, result,
                                  payload->>'next_run_at', payload->'device_busy', notion_props->>'qiumi_control_feedback'`;
const FOUNDATION_RUN_ID_SQL = "tasks.result#>>'{foundation_runner,run_id}'";

function qiumiReceiptQuery(actionSchema) {
  if (actionSchema && !/^[a-z_][a-z0-9_]{0,62}$/.test(actionSchema)) throw Error('commander_action_schema_invalid');
  const actionTable = actionSchema ? `"${actionSchema}".commander_activity_actions` : 'commander_activity_actions';
  return `
    WITH receipts AS (
      SELECT id, title, status, error_message, blocked_reason, blocked_detail, result, notion_props, updated_at,
             payload->>'notion_zh_page_id' AS zh_page_id,
             payload->>'notion_page_id' AS en_page_id,
             payload->>'source' AS source,
             payload->>'execution_mode' AS execution_mode, payload->>'resolved_auth_mode' AS resolved_auth_mode,
             ${ACTIVITY_DECLARATION_SQL} AS workflow_activities,
             live.actions AS foundation_activity_actions,
             payload->>'next_run_at' AS next_run_at, payload->'device_busy' AS device_busy,
             -- 新版终态文案通过原指纹扫描重投，仍由原有人工态守卫和写回去重。
             CASE WHEN status IN ('failed', 'blocked') AND payload->>'source' = '${NOTION_FOUNDATION_SOURCE}'
                  THEN 'foundation-terminal-v2:' ELSE '' END ||
             CASE WHEN status = 'completed' AND payload->>'source' = '${NOTION_FOUNDATION_SOURCE}'
                       AND result#>'{foundation_result,workflow_verification}' IS NOT NULL
                  THEN md5(jsonb_build_array(${RECEIPT_FIELDS_SQL}, ${ACTIVITY_DECLARATION_SQL}, 'verified-native-progress-v1')::text)
                  WHEN live.actions IS NOT NULL
                  THEN md5(jsonb_build_array(${RECEIPT_FIELDS_SQL}, ${ACTIVITY_DECLARATION_SQL}, live.actions)::text)
                  WHEN ${ACTIVITY_DECLARATION_SQL} IS NULL
                  THEN md5(jsonb_build_array(${RECEIPT_FIELDS_SQL})::text)
                  ELSE md5(jsonb_build_array(${RECEIPT_FIELDS_SQL}, ${ACTIVITY_DECLARATION_SQL})::text)
             END AS receipt_fingerprint
        FROM tasks
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('id', activity_key, 'state', state, 'receipt', saved)
                           ORDER BY created_at, activity_key) AS actions
            FROM (
              SELECT DISTINCT ON (activity_key) activity_key, state, a.result AS saved, created_at
                FROM ${actionTable} a
               WHERE tasks.task_type = 'workflow_dispatch'
                 AND tasks.status = 'in_progress'
                 AND tasks.payload->>'source' = '${NOTION_FOUNDATION_SOURCE}'
                 AND a.run_id = CASE WHEN ${FOUNDATION_RUN_ID_SQL} ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                                     THEN (${FOUNDATION_RUN_ID_SQL})::uuid END
                 AND a.identity->>'task_id' = tasks.id::text
                 AND a.identity->>'run_id' = a.run_id::text
                 AND a.identity->>'definition_sha256' = tasks.result#>>'{foundation_runner,run,definition_sha256}'
                 AND a.identity->>'activity_key' = a.activity_key
               ORDER BY activity_key, attempt DESC
            ) AS latest
        ) AS live ON TRUE
       WHERE (payload->>'notion_zh_page_id' IS NOT NULL OR payload->>'notion_page_id' IS NOT NULL)
         -- 中文行由 qiumi_task 父任务或通用 Workflow 原任务回写。
         AND (task_type = 'qiumi_task'
           OR (task_type = 'workflow_dispatch' AND payload->>'source' IN (${standaloneWorkerSourceList})
               AND payload->>'notion_page_id' IS NOT NULL AND payload->>'notion_zh_page_id' IS NULL)
           OR (task_type = 'workflow_dispatch' AND payload->>'source' = '${NOTION_FOUNDATION_SOURCE}'
               AND payload->>'notion_page_id' IS NOT NULL))
    )
    SELECT * FROM receipts
     WHERE (notion_props->>'qiumi_pushed_receipt') IS DISTINCT FROM receipt_fingerprint
        OR notion_props ? 'qiumi_human_hold'
     ORDER BY (notion_props ? 'qiumi_human_hold') ASC, updated_at DESC
     LIMIT 50`;
}

export const PUSH_QIUMI_QUERY = qiumiReceiptQuery();

// 不把结构化 detail 隐式转成 [object Object]，只读取面向人的字段。
const readableReason = (value) => typeof value === 'string' ? value.trim()
  : value && typeof value === 'object'
    ? ['message', 'reason', 'summary'].map((key) => value[key]).find((v) => typeof v === 'string' && v.trim())?.trim() || ''
    : '';
const reasonTextOf = (t) => readableReason(t.error_message) || readableReason(t.blocked_detail) || readableReason(t.blocked_reason);

const bizToday = () => new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 10); // 业务日早 4 点切

/** Brain → 中文页（zh 通道 ≤50/轮）+ 英文页 Status。人工态行只更指纹不写页。 */
export async function pushQiumiStatus(pool, token, {
  notionReq = defaultNotionReq, today = bizToday, now = () => new Date(),
  actionSchema = process.env.COMMANDER_DATABASE_SCHEMA,
} = {}) {
  const { rows } = await pool.query(actionSchema ? qiumiReceiptQuery(actionSchema) : PUSH_QIUMI_QUERY);
  let pushed = 0; let skippedHuman = 0; let skippedNoMap = 0; let skippedGone = 0;
  const failures = [];
  // 行与行互相隔离：单行抛错曾中止整步，同轮排在它后面的行全都推不上去（09-28/29 两次实测，十余行卡在「排队」）。
  // 页面已不在（404 / 已归档）是永久失败 → 记指纹不再重扫；其余错误不记指纹，下轮重试，本轮末尾整体报错。
  for (const t of rows) {
    try {
      const outcome = await pushOneQiumiRow(pool, token, t, { notionReq, today, now });
      if (outcome === 'pushed') pushed += 1;
      else if (outcome === 'human') skippedHuman += 1;
      else if (outcome === 'nomap') skippedNoMap += 1;
      else if (outcome === 'gone') skippedGone += 1;
    } catch (err) {
      failures.push(`${t.id}: ${err?.message ?? err}`);
    }
  }
  if (failures.length) {
    throw new Error(`${failures.length} 行回写失败（其余行已照常处理）：${failures.slice(0, 3).join(' | ')}`);
  }
  return { pushed, skippedHuman, skippedNoMap, skippedGone };
}

const isPageGone = (err) => Number(err?.status) === 404 || /archived/i.test(String(err?.message ?? ''));

/** 排队等待期的「OpenClaw结果」：手机忙回队（lib/qiumi-device-busy.js）写忙提示，否则写已排期。 */
function waitingNoteOf(t) {
  const busy = t.device_busy;
  if (busy && busy.next_run_at && sameInstant(busy.next_run_at, t.next_run_at)) {
    return deviceBusyNote({ owner: busy.owner, nextRunAt: t.next_run_at, attempts: busy.attempts ?? 1 });
  }
  return scheduledNote(t.next_run_at);
}

/** 手机忙到截止仍未执行：失败态照常写（状态/清任务号），「OpenClaw结果」换成过期提示。owner 取最后一次回报。 */
function withDeviceBusyExpiredNote(write, t) {
  if (t.status !== 'failed' || t.error_message !== DEVICE_BUSY_EXPIRED_REASON || !write) return write;
  const owner = t.result?.device_busy?.owner ?? t.device_busy?.owner ?? null;
  return { properties: { ...write.properties, 'OpenClaw结果': { rich_text: text(deviceBusyExpiredNote({ owner })) } } };
}

/** 单行回写，返回 pushed / human / nomap / gone；非永久错误原样抛出。 */
async function pushOneQiumiRow(pool, token, t, { notionReq, today, now }) {
  // hold 非空 = 本轮放弃推送是因为人工占着中文页：留保留标记，下轮无论 Brain 状态变没变都要重扫。
  // 推送成功则必须把标记减掉，否则这行会永远留在扫描集合里。
  const stamp = (hold = null) => pool.query(
    `UPDATE tasks SET notion_props = (COALESCE(notion_props,'{}'::jsonb)
       || jsonb_build_object('qiumi_pushed_status', $2::text, 'qiumi_pushed_receipt', $3::text)
       || CASE WHEN $4::text IS NOT NULL THEN jsonb_build_object('qiumi_human_hold', $4::text) ELSE '{}'::jsonb END)
       ${hold ? '' : "- 'qiumi_human_hold'"} WHERE id=$1`,
    [t.id, t.status, t.receipt_fingerprint ?? null, hold],
  );
  const map = QIUMI_STATUS_MAP[t.status];
  if (!map || !map.zh) { await stamp(); return 'nomap'; }
  try {
    if (!t.zh_page_id && t.en_page_id) {
      const outcome = await pushEnglishTask(token, t, notionReq);
      if (outcome === 'human') await stamp('english_human_status');
      else {
        await pool.query(`UPDATE tasks SET notion_props=COALESCE(notion_props,'{}'::jsonb)
          || jsonb_build_object('qiumi_pushed_en_status',$2::text) WHERE id=$1`,
        [t.id, enStatusFor(t.status, {blockedReason: t.blocked_reason})]);
        await stamp();
      }
      return outcome;
    }
    const zhPage = await withBackoff(() => notionReq(token, `/pages/${t.zh_page_id}`, 'GET'));
    // 主理人删掉（归档）的中文行永远写不进去（400 Can't edit archived），09-28 实测 48h 重试 586 次。
    if (zhPage?.archived || zhPage?.in_trash) { await stamp(); return 'gone'; }
    const zhStatus = zhPage?.properties?.['状态']?.status?.name ?? null;
    const enStatus = enStatusFor(t.status, { blockedReason: t.blocked_reason });
    const patchEn = () => (t.en_page_id && enStatus
      ? withBackoff(() => notionReq(token, `/pages/${t.en_page_id}`, 'PATCH', { properties: { Status: { status: { name: enStatus } } } }))
      : null);
    // 主理人自己拖的「阻塞」(owner_hold)：中文页永不写，只同步英文 Blocked；不挂保留标记，英文只写这一次
    if (t.status === 'blocked' && t.blocked_reason === OWNER_HOLD_REASON) {
      await patchEn();
      await stamp();
      return 'human';
    }
    // 页面已是「淘汰」且任务确已取消：无需再写中文页（不碰主理人刚编辑的页），只补英文 Cancelled。
    // 页面是「淘汰」但任务还没取消 = 主理人的急停命令尚未处理完，按人工态保留，不得覆盖成别的状态。
    const alreadyDiscarded = zhStatus === '淘汰' && map.zh === '淘汰';
    if (ZH_HUMAN_ONLY_STATUSES.includes(zhStatus) || (zhStatus === '淘汰' && !alreadyDiscarded)) {
      await stamp(zhStatus);
      return 'human';
    }
    // 排队中但没到预期开始时间：中文写排队中并附已排期/手机忙提示（决策 51c09285）
    const scheduled = t.status === 'queued' && isFuture(t.next_run_at, now());
    const terminalReason = publicFoundationFailureOf(t);
    const write = scheduled
      ? { properties: { '状态': { status: { name: map.zh } }, 'OpenClaw结果': { rich_text: text(waitingNoteOf(t)) } } }
      : withDeviceBusyExpiredNote(zhWriteFor(t.status, {
        reason: terminalReason ?? reasonTextOf(t),
        resultText: terminalReason !== null ? '' : t.status === 'in_progress' ? readableReason(t.result?.dispatch_uncertain) : resultTextOf(t.result), today: today(), blockedReason: t.blocked_reason ?? null,
      }), t);
    const diagnostic = preflightBlockOf(t);
    const nativeResult = verifiedNativeResult(t);
    const route = t.source === NOTION_FOUNDATION_SOURCE ? modeLines(t) : [];
    const progress = [...route, activityProgressOf(t, diagnostic, nativeResult)].filter(Boolean).join('\n');
    const deviceBlock = terminalReason === null && t.status === 'blocked' && t.blocked_reason?.startsWith('notion_phone_')
      ? reasonTextOf(t) : '';
    const summary = [progress, nativeResult?.summary, terminalReason].filter(Boolean).join('\n');
    if (write && !alreadyDiscarded) {
      if (t.source === NOTION_FOUNDATION_SOURCE && parseZhPage(zhPage).taskNo === `en:${id32(t.en_page_id)}`) {
        write.properties['OpenClaw任务号'] = { rich_text: text(`brain:${t.id}`) };
      }
      if (progress) {
        const prior = diagnostic ? '' : plain(write.properties['OpenClaw结果']?.rich_text);
        write.properties['OpenClaw结果'] = { rich_text: text([progress, prior].filter(Boolean).join('\n')) };
      }
      await withBackoff(() => notionReq(token, `/pages/${t.zh_page_id}`, 'PATCH', write));
      if (summary) await syncTaskProgress(token, t.zh_page_id, {
        title: t.title, status: map.zh, result: { summary },
      }, notionReq);
    }
    if ((summary || deviceBlock) && t.en_page_id) await syncTaskProgress(token, t.en_page_id, {
      title: t.title, status: enStatus, result: { summary: [summary, deviceBlock].filter(Boolean).join('\n') },
    }, notionReq);
    await patchEn();
  } catch (err) {
    if (!isPageGone(err)) throw err;
    await stamp();
    return 'gone';
  }
  await stamp();
  return 'pushed';
}

/** 急停四个查询（淘汰/阻塞/委派/排队中），且必须 OpenClaw任务号 以 brain: 开头（归属铁律） */
/** 主理人急停与 queued 改期，查询/解析中文页后交给 Brain 写入模块。 */
export async function applyOwnerStops(pool, token, { notionReq = defaultNotionReq, now = () => new Date() } = {}) {
  const groups = await Promise.all(
    OWNER_STOP_FILTERS.map((filter) => queryAll(notionReq, token, GTD_DB_ID, filter)),
  );
  // 委派（旧页/主理人手拖）与排队中（系统对 queued 任务写的新页）同属「恢复与改期」组
  const [discarded, holds, delegated, queued] = groups.map((pages) => pages.map(parseZhPage));
  const redelegated = [...new Map([...delegated, ...queued].map((zh) => [zh.id, zh])).values()];
  const english = await readEnglishControls(pool, token, notionReq);
  for (const control of english) (control.action === 'cancel' ? discarded : holds).push(control.page);
  const ownerStats = await applyOwnerChanges(pool, [discarded, holds, redelegated], { now });
  await acknowledgeEnglishControls(pool, token, english, ownerStats, notionReq);
  const deviceStats = await rerouteUnresolvedDevices(pool, token, { notionReq, parsePage: parseZhPage });
  return { ...ownerStats, ...deviceStats };
}

/** 单步失败只 warn 不抛：一条通道挂掉不能拖垮同一轮里剩下的四条。 */
const safe = async (label, fn) => {
  try {
    return await fn();
  } catch (err) {
    console.warn(`[notion-gtd] ${label} 失败: ${err.message}`);
    return { error: err.message };
  }
};

/**
 * 一轮完整同步，顺序固定：zh→en → 完整英文接单 → 急停 → 回写。
 * 顺序要紧：先把人写的行同步成英文行，再入账拿 task id，急停排在回写前——
 * 否则本轮刚被主理人拖到「淘汰」的行会先被回写成别的状态，人机互踩。
 */
export async function runGtdSyncOnce(pool, {
  token = null, env = process.env, notionReq = defaultNotionReq,
  syncZhToEn: zhToEnFn = syncZhToEn,
  pullMarked: ingestFn = pullNotionTasks, applyOwnerStops: stopsFn = applyOwnerStops,
  pushQiumiStatus: pushFn = pushQiumiStatus, onStep = () => {}, isAbandoned = () => false,
} = {}) {
  // 取 token 也算一步：凭据没配/取不到时整轮四步统一报 notion_token_missing 并返回，
  // 不抛——抛出去会穿过定时回调变成未捕获 rejection，整个循环从此哑掉。
  let tok = token;
  if (!tok) {
    try {
      tok = getToken();
    } catch (err) {
      console.warn(`[notion-gtd] 取 Notion token 失败: ${err.message}`);
      tok = null;
    }
  }
  if (!tok) {
    const e = Object.freeze({ error: 'notion_token_missing' });
    return { zhToEn: e, ingest: e, stops: e, push: e, at: new Date().toISOString() };
  }
  const sinceIso = env.QIUMI_SYNC_SINCE || null;
  const common = {
    notionReq,
    fetchPageContent: (token, pageId) => fetchNotionPageContent(token, pageId, { requireComplete: true }),
  };
  // 超时后旧轮不能与新轮并发写（旧轮不能继续占用同一同步入口）；
  // 每步边界检查 isAbandoned，被放弃的轮最多再跑完当前步。
  // 每步前上报步名：整轮超时时唯一能说出"卡在哪"的证据（09-24 卡死 8.4h 事后无法复原就是缺这个）
  const stepNames = ['zh→en', '入账', '急停', '回写'];
  const stepFns = [
    () => zhToEnFn(pool, tok, { ...common, sinceIso }),
    () => ingestFn(pool, tok, { env }),
    () => stopsFn(pool, tok, { notionReq }),
    () => pushFn(pool, tok, { notionReq }),
  ];
  const out = {};
  const keys = ['zhToEn', 'ingest', 'stops', 'push'];
  if (env.CECELIA_ENTERPRISE_INTAKE) {
    stepNames.unshift('收集草稿');
    keys.unshift('drafts');
    stepFns.unshift(() => syncIntakeDrafts({
      databaseId: GTD_DB_ID, token: tok, env, notionReq, queryAll, abandoned: isAbandoned,
    }));
  }
  for (let i = 0; i < stepNames.length; i += 1) {
    if (isAbandoned()) {
      onStep(null);
      return { ...out, abandoned: true, abandoned_before: stepNames[i], at: new Date().toISOString() };
    }
    onStep(stepNames[i]);
    out[keys[i]] = await safe(stepNames[i], stepFns[i]);
  }
  onStep(null);
  return { ...out, at: new Date().toISOString() };
}

let loopTimer = null;
let lastRun = null;
/** 最后一轮**真正跑完**的时刻；超时的轮不推进。活性只认它，不认哨兵时间戳（handler 立即返回，哨兵每分钟都新）。 */
let lastCompletedAt = null;
/** 循环起定时器那一刻的时刻；一轮都没完成过时的兜底（见 gtdSyncJobHandler）。 */
let loopStartedAt = null;

/** 模块级单例重置（测试用；vitest 侧一般靠 vi.resetModules()）。 */
export function __resetGtdSyncLoopForTest() { loopTimer = null; lastRun = null; lastCompletedAt = null; loopStartedAt = null; }

const ISO_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const validSince = (v) => typeof v === 'string' && ISO_RE.test(v.trim()) && !Number.isNaN(Date.parse(v.trim()));

export const DEFAULT_ROUND_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 30s 自循环（幂等）。默认关闭：QIUMI_SYNC_ENABLED!=='true' 时既不起定时器也不碰 Notion。
 * 与 us-vps 旧脚本并存期的起算点 QIUMI_SYNC_SINCE 必须由切换脚本写死进部署 env：
 * 缺失或非法即 fail-closed 不起循环。进程自己拿"当下"补一个，等于每次重启都换窗口——
 * 重启前那段时间建的行会被静默漏掉，且两台机器各算各的，账对不上。
 *
 * 整轮总超时（QIUMI_SYNC_ROUND_TIMEOUT_MS，默认 5min）：2026-09-24 00:41Z 一轮里某个 await
 * 永不返回，inFlight 永真，之后每 30s 的触发全部跳过、handler 仍回报 running，卡死 8.4h 无人知。
 * 单请求有超时不等于整轮有超时；超时即释放 inFlight、记下卡在哪一步，迟到的结果丢弃；
 * 被放弃的旧轮在下一步边界停下，最多再跑完当前步。
 */
export function ensureGtdSyncLoop(pool, {
  env = process.env, setIntervalFn = setInterval, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  intervalMs, runOnce = runGtdSyncOnce,
} = {}) {
  if (env.QIUMI_SYNC_ENABLED !== 'true') return { started: false, running: false };
  if (loopTimer) return { started: false, running: true };
  if (!validSince(env.QIUMI_SYNC_SINCE)) {
    console.warn(`[notion-gtd] 未起循环：QIUMI_SYNC_SINCE 缺失或非法 ISO（当前 ${env.QIUMI_SYNC_SINCE ?? '<未设>'}），并存期起算点必须由部署 env 写死`);
    return { started: false, running: false, reason: 'missing_since' };
  }
  const ms = intervalMs ?? Number(env.QIUMI_SYNC_INTERVAL_MS || 30_000);
  const rawTimeout = Number(env.QIUMI_SYNC_ROUND_TIMEOUT_MS);
  // 与 QIUMI_SYNC_SINCE 同款 fail-closed：非法值（NaN/0/负）回落默认，否则 setTimeout(NaN) 按 1ms 触发，同步永远完不成
  const roundTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_ROUND_TIMEOUT_MS;
  let inFlight = false;
  let currentStep = null;
  let round = 0;
  loopStartedAt = new Date().toISOString();
  loopTimer = setIntervalFn(async () => {
    if (inFlight) return; // 重入守卫：慢轮（Notion 退避）不许叠加
    inFlight = true;
    round += 1;
    const myRound = round;
    let abandoned = false;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeoutFn(() => resolve({ __roundTimedOut: true }), roundTimeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
    });
    try {
      const result = await Promise.race([
        // 按轮次门控：被超时放弃的旧轮若还在后台跑，它迟到的 onStep 不得改写当前轮的步名
        runOnce(pool, {
          env, onStep: (s) => { if (myRound === round) currentStep = s; }, isAbandoned: () => abandoned,
        }),
        timeout,
      ]);
      if (result?.__roundTimedOut) {
        const at = new Date().toISOString();
        console.warn(`[notion-gtd] 整轮超时 ${roundTimeoutMs}ms，卡在步骤「${currentStep ?? '未知'}」，释放 inFlight（第 ${myRound} 轮）`);
        lastRun = { error: 'round_timeout', step: currentStep, at };
        abandoned = true;
      } else {
        lastRun = result;
        lastCompletedAt = result?.at ?? new Date().toISOString();
      }
    } catch (err) {
      // 兜底：runGtdSyncOnce 已逐步吞错，这里防的是它自己意外抛——
      // 定时回调里的 rejection 没人接，会变成未捕获异常把循环整死。
      console.warn('[notion-gtd] 本轮失败:', err.message);
      lastRun = { error: err.message, at: new Date().toISOString() };
    } finally {
      clearTimeoutFn(timer);
      currentStep = null;
      inFlight = false;
    }
  }, ms);
  if (typeof loopTimer?.unref === 'function') loopTimer.unref();
  console.log(`[notion-gtd] 同步循环已启动（${ms}ms，since=${env.QIUMI_SYNC_SINCE}，整轮超时 ${roundTimeoutMs}ms）`);
  return { started: true, running: true };
}

/** scheduler-jobs handler：只确保循环在跑并回报上次结果，立即返回，不阻塞 60s 串行轮。liveness_at = 最后一轮真正跑完的时刻。 */
export async function gtdSyncJobHandler(pool, opts = {}) {
  const s = ensureGtdSyncLoop(pool, opts);
  const failedSteps = !s.running ? (s.reason ? ['configuration'] : [])
    : lastRun?.error ? ['round']
      : ['zhToEn', 'ingest', 'stops', 'push'].filter(step => lastRun?.[step]?.error);
  // 没完成过任何一轮时用循环启动时刻兜底：开机首轮就挂住的循环也能按尺子在 900s 后翻 dead，而不是回退哨兵 at 永远 ok
  return { loop: s.running ? 'running' : 'disabled', ok: failedSteps.length === 0,
    ...(failedSteps.length ? { error: `notion_sync_failed: ${failedSteps.join(',')}` } : {}),
    lastRun, liveness_at: lastCompletedAt ?? loopStartedAt };
}
